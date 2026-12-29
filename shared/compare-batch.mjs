import { comparisonMessage, inlineDiff, readable } from './compare-text.mjs'
import { listMarkdownSectionIds, markdownSelectionSelector, parseMarkdownDocument, selectMarkdownNodes } from './markdown-selector.mjs'
import { projectLinkHref } from './project-link.mjs'

function passageBody(node) {
  let start = node.start + 1, end = node.end
  const { lines } = node
  while (start < end && !lines[start].trim()) start++
  while (start < end && !lines[end - 1].trim()) end--
  const fence = lines[start]?.match(/^\s*(`{3,}|~{3,})/)?.[1]
  if (fence && end > start + 1) {
    const closes = new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`)
    if (lines.slice(start + 1, end).findIndex(line => closes.test(line)) === end - start - 2) {
      start++
      end--
    }
  }
  return lines.slice(start, end).join('\n')
}

function parseEdit(node, args) {
  const title = node.heading || node.id
  const fail = reason => { throw new Error(`Edit “${title}” (line ${node.start + 1}): ${reason}`) }
  let file
  for (let parent = node; parent && file === undefined; parent = parent.parent) file = parent.attrs.file
  file ??= args.file
  if (typeof file !== 'string' || !file.trim() || /[\r\n\0]/.test(file)) fail('Missing or invalid target file. Set file on the edit, a parent heading or the call.')
  const children = node.children.filter(child => child.type === 'section')
  const originals = children.filter(child => child.classes.includes('before'))
  const choices = children.filter(child => child.classes.includes('option'))
  if (originals.length !== 1 || !choices.length || choices.includes(originals[0])) {
    fail('Expected exactly one {.before} child and at least one separate {.option} child.')
  }
  const before = passageBody(originals[0])
  if (!before.trim()) fail('The {.before} passage is empty.')
  const apply = args.apply === true || node.attrs.apply === 'true'
  const edited = typeof args.edited === 'boolean' ? args.edited : node.attrs.edited === 'true'
  if (apply && (args.edited === false || node.attrs.edited === 'false')) fail('apply: true conflicts with edited: false.')
  if ((apply || edited) && choices.length !== 1) fail('apply: true or edited: true requires exactly one {.option}.')
  const options = choices.map(child => {
    const title = child.heading
    const generic = /^(?:option|alternative|proposal|after|replacement)(?:\s+(?:\d+|[a-z]))?\.?$/i.test(title)
    const why = child.attrs.why?.trim() || node.attrs.why?.trim() || (!generic && title)
    if (!why) fail(`Missing why for {.option} on line ${child.start + 1}. Give it a descriptive heading or a why attribute.`)
    return { title: generic ? '' : title, after: passageBody(child), why }
  })
  return { title, file, before, options, apply, edited: apply || edited }
}

/** Select on the original tree so a selected edit keeps the nearest file attribute. */
export function parseCompareBatch(markdown, args = {}) {
  const root = parseMarkdownDocument(markdown.replace(/\r\n/g, '\n'))
  const selection = args.selector === undefined ? { matches: [root] }
    : selectMarkdownNodes(root, markdownSelectionSelector(args.selector))
  if (selection.error) {
    throw new Error(`${selection.error}\nSections in this file: ${listMarkdownSectionIds(markdown).join(', ') || '(none)'}`)
  }
  const selected = new Set(selection.matches)
  const edits = []
  function visit(node, inScope) {
    const active = inScope || selected.has(node)
    if (active && node.classes.includes('edit')) edits.push(parseEdit(node, args))
    for (const child of node.children) if (child.type === 'section') visit(child, active)
  }
  visit(root, false)
  if (!edits.length) throw new Error('No {.edit} headings in the selected Markdown.')
  return edits
}

const quote = text => text.split('\n').map(line => `> ${line}`.trimEnd()).join('\n')
const link = href => ` · [Open in Edits](${href})`
const proposal = (place, option) => [place.lead, option.after.trim(), place.tail].filter(Boolean).join(' ')

function compactPassage(edit, href, names, single, mixed) {
  const { file, line, title, options, place, edited } = edit
  const read = text => readable(text, file, names)
  const many = options.length > 1
  const label = mixed ? (edited ? 'Applied' : 'Proposed') + ' · ' : ''
  const location = `\`${file}\`, line ${line}`
  const blocks = [single ? `**${location}.**${link(href)}`
    : `**${label}${location} — ${title}.**${many ? '' : ' ' + options[0].why}${link(href)}`]
  const prior = place.versions.find(v => v.name === 'Before this edit')
  for (const version of place.versions) {
    if (version === prior) continue
    const body = version.missing ? `*${version.missing}*` : read(version.passage) || '*Nothing here.*'
    blocks.push(`**${version.name}**\n\n${quote(body)}`)
  }
  const baseline = edited ? (prior?.passage ?? edit.before) : place.now
  const original = read(baseline)
  const choices = options.map(option => {
    const text = read(edited ? place.now : proposal(place, option))
    return { ...option, text, diff: inlineDiff(original, text) }
  })
  if (choices.some(choice => !choice.diff)) {
    blocks.push(`**${edited ? 'Before this edit' : 'Now'}**\n\n${quote(original)}`)
  }
  choices.forEach(({ title, why, diff, text }, i) => {
    const heading = many ? `**Option ${i + 1}${title ? ' — ' + title : ''}**${title === why ? '' : ' ' + why}\n\n`
      : diff ? '' : `**${edited ? 'Now' : 'Option'}**\n\n`
    blocks.push(heading + quote(diff || text || '*Cut.*'))
  })
  return blocks.join('\n\n')
}

/** One chat envelope. Keep the existing single-passage text and metadata intact. */
export function compareBatchMessage(project, edits, names) {
  const entries = edits.map(({ file, line, edited, slot_id, option_id, option_ids }) => {
    const ids = Array.isArray(option_ids) && option_ids.length
      ? option_ids.filter(Boolean)
      : (option_id ? [option_id] : [])
    return {
      file,
      line,
      edited,
      slot_id: slot_id || null,
      ...(ids.length ? { option_id: ids[0] } : {}),
      ...(ids.length > 1 ? { option_ids: ids } : {}),
      edits_href: projectLinkHref({ project, edits: slot_id || '1' }),
    }
  })
  const single = edits.length === 1
  const edited = edits.every(edit => edit.edited)
  const mixed = !edited && edits.some(edit => edit.edited)
  const compare = single ? { project, ...entries[0] }
    : { project, edited, entries, edits_href: projectLinkHref({ project, edits: '1' }) }
  if (single && edits[0].options.length === 1) {
    const { file, line, place, options: [option], apply } = edits[0]
    const message = comparisonMessage({
      file, line, why: option.why, versions: place.versions, now: place.now, names,
      editsHref: compare.edits_href, applied: apply, option: edited ? null : proposal(place, option),
    })
    return { message, compare }
  }
  const blocks = edits.map((edit, i) => compactPassage(edit, entries[i].edits_href, names, single, mixed))
  if (!single) {
    const status = mixed ? '' : edited ? ' applied' : ' proposed'
    blocks.unshift(`**${edits.length} edits${status}** in ${project}${link(compare.edits_href)}`)
  }
  return { message: blocks.join('\n\n'), compare }
}
