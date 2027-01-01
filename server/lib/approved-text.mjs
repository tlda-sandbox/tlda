/**
 * What somebody approved in one version of a paper, found in another.
 *
 * A mark says which version it was made on and which of its text it covers.
 * Every answer here is worked out from the marks alone, for the version asked
 * about, so nothing is carried from build to build and a change that is undone
 * gets its approval back.
 *
 * Approval belongs to whole sentences (shared/tex-sentences.mjs). One is still
 * approved where it reads the same, prints the same, and is known to be the
 * same one. When any of that is in doubt it isn't: showing something as
 * approved that wasn't is the worst this can do.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { promisify } from 'node:util'
import { readBlobs } from './doc-history-index.mjs'
import { texSentences } from '../../shared/tex-sentences.mjs'

const git = promisify(execFile)
const FIGURES = ['', '.pdf', '.png', '.jpg', '.jpeg', '.svg', '.eps', '.tex']

/** Files of a version as `path → blob`, by one listing of its tree. */
async function tree(repoDir, commit) {
  const { stdout } = await git('git', ['ls-tree', '-rz', commit], { cwd: repoDir, timeout: 15_000, maxBuffer: 64 * 1024 * 1024 })
  const files = new Map()
  for (const row of stdout.split('\0')) {
    const [meta, path] = row.split('\t')
    if (path) files.set(path, meta.split(' ')[2])
  }
  return files
}

/**
 * A version of a paper: the files its documents print, each with its
 * sentences. `roots` are the paper's documents; those the version hasn't got
 * are left out. A sentence's `prints` is everything it depends on besides its
 * own words: the paper's own commands, the figures it shows, and the
 * conditions it is printed under.
 */
// Only whether two of these are equal is ever asked, and they can be long.
const digest = text => createHash('sha1').update(text).digest('base64')

/** What is kept of a file once it is read: its words as places only, `[from, to, from, to, …]`. */
function readFileOf(text) {
  const { sentences, definitions, reads } = texSentences(text)
  return { definitions, reads, sentences: sentences.map(({ key, tokens, ...sentence }) => {
    const words = new Uint32Array(2 * tokens.length)
    for (let i = 0; i < tokens.length; i++) { words[2 * i] = tokens[i].from; words[2 * i + 1] = tokens[i].to }
    return { ...sentence, key: digest(key), words, ...(sentence.own && { own: digest(sentence.own) }) }
  }) }
}

/** Whether any of a sentence's words passes. */
export function someWord({ words }, test) {
  for (let i = 0; i < words.length; i += 2) if (test(words[i], words[i + 1])) return true
  return false
}

export function paperVersion({ commit, files, texts, roots, parsed = new Map() }) {
  const parse = path => {
    if (!parsed.has(path)) parsed.set(path, readFileOf(texts.get(path)))
    return parsed.get(path)
  }
  const find = (from, root, name, extensions) => {
    for (const base of [posix.dirname(root), posix.dirname(from)]) for (const extension of extensions) {
      const path = posix.normalize(posix.join(base, name + extension))
      if (texts.has(path)) return path
    }
    return null
  }
  const papers = new Map()
  const present = roots.filter(root => texts.has(root))
  for (const root of present) {
    // Read in TeX's order, with the paper's own switches set as it sets them, so
    // a branch it doesn't take is not part of the paper. `null` is a switch set
    // under a condition that can't be told; that condition stays in the answer.
    const definitions = new Map(), printed = new Map(), seen = new Set(), switches = new Map()
    const around = inside => {
      const open = []
      for (const condition of inside) {
        const name = condition.replace(/~else$/, ''), value = switches.get(name)
        if (typeof value !== 'boolean') open.push(condition)
        else if (value === (name !== condition)) return null
      }
      return open
    }
    const visit = (path, outside, code) => {
      if (seen.has(path)) return
      seen.add(path)
      const { sentences, reads, definitions: own } = parse(path)
      const events = [
        ...reads.map(read => ({ ...read, kind: 'read' })), ...own.map(made => ({ ...made, kind: 'definition' })),
        ...(code ? [] : sentences.map(sentence => ({ kind: 'sentence', at: sentence.from, inside: sentence.inside, sentence }))),
      ].sort((a, b) => a.at - b.at)
      if (!code) printed.set(path, new Map())
      for (const event of events) {
        const inside = around(event.inside)
        if (!inside) continue
        const conditions = [...outside, ...inside]
        if (event.kind === 'sentence') printed.get(path).set(event.sentence, conditions)
        else if (event.kind === 'read') {
          const found = event.code ? find(path, root, event.file, ['.sty', '.cls']) : find(path, root, event.file, ['', '.tex'])
          if (found) visit(found, conditions, code || event.code)
        } else if (event.flag !== undefined) {
          const value = conditions.length ? null : event.flag
          switches.set(event.name, value)
          definitions.set(event.name, [...value === null ? definitions.get(event.name) ?? [] : [], { says: [...conditions, String(event.flag)].join('\u001f'), uses: [] }])
        } else {
          if (!definitions.has(event.name)) definitions.set(event.name, [])
          definitions.get(event.name).push({ says: [...conditions, event.says].join('\u001f'), uses: event.uses ?? [] })
        }
      }
    }
    visit(root, [], false)
    // What a command comes to: its definitions and those of every command in them.
    const known = new Map()
    const meaning = name => {
      if (known.has(name)) return known.get(name)
      const reached = new Map(), next = [name]
      while (next.length) {
        const command = next.pop()
        if (reached.has(command) || !definitions.has(command)) continue
        reached.set(command, definitions.get(command).map(({ says }) => says).join('\u001e'))
        for (const { uses } of definitions.get(command)) next.push(...uses, ...uses.map(use => /^\\(begin|end)\{/.test(use) ? use.replace(/^\\(begin|end)/, '') : use))
      }
      const means = reached.size ? digest([...reached].sort(([a], [b]) => a < b ? -1 : 1).map(pair => pair.join('=')).join('\u001d')) : ''
      known.set(name, means)
      return means
    }
    for (const [path, sentences] of printed) {
      if (!papers.has(path)) papers.set(path, [])
      papers.get(path).push({ sentences, meaning })
    }
  }
  const shown = name => {
    const wanted = posix.normalize(name)
    const found = [...files].filter(([path]) => FIGURES.some(extension => path === wanted + extension || path.endsWith(`/${wanted}${extension}`)))
    return found.length && !/[\\#]/.test(name) ? found.map(([, blob]) => blob).sort().join() : `unknown in ${commit}`
  }
  const sentences = []
  const byFile = new Map()
  for (const [path, readers] of papers) {
    const own = parse(path).sentences.filter(sentence => readers.some(({ sentences }) => sentences.has(sentence))).map((sentence, at) => {
      const pictures = sentence.files.map(shown).join('\u001d')
      const prints = readers.filter(({ sentences }) => sentences.has(sentence)).map(({ sentences, meaning }) => {
        const around = sentences.get(sentence)
        const commands = [...new Set([...sentence.uses, ...around.map(condition => condition.replace(/~else$/, ''))])].map(meaning).filter(Boolean).sort()
        return digest([around.join(), commands.join('\u001d'), pictures].join('\u001c'))
      })
      const { key, from, to, words, display, own, telling, joins } = sentence
      return { key, from, to, words, file: path, at, prints, ...(display && { display }), ...(own && { own, telling }), ...(joins && { joins }) }
    })
    byFile.set(path, own)
    for (const sentence of own) { sentence.index = sentences.length; sentences.push(sentence) }
  }
  return { commit, roots: present, texts, byFile, sentences }
}

/** The last `most` of what `make` gave, by key. What failed is not kept. */
export function keeping(most) {
  const kept = new Map()
  return (key, make) => {
    const value = kept.get(key) ?? make()
    kept.delete(key)
    kept.set(key, value)
    Promise.resolve(value).catch(() => { if (kept.get(key) === value) kept.delete(key) })
    if (kept.size > most) kept.delete(kept.keys().next().value)
    return value
  }
}

// A commit never changes, so a version is read once. One takes a tenth of a
// second for a long paper and about a megabyte to keep, without its text; every
// approval somebody types is made on a version of its own. Most versions of a
// paper in many files share nearly all of them.
const versions = keeping(200), texted = keeping(4), readFiles = keeping(1000)

/** A version of a paper with its text, as it is asked about. */
export function readPaperVersion(repoDir, commit, roots) {
  const key = [repoDir, commit, ...roots].join('\0')
  return texted(key, async () => {
    const files = await tree(repoDir, commit)
    const source = [...files].filter(([path]) => /\.(tex|sty|cls)$/i.test(path))
    const blobs = await readBlobs(repoDir, source.map(([, blob]) => blob))
    const texts = new Map(source.map(([path, blob]) => [path, blobs.get(blob)?.toString('utf8') ?? '']))
    const parsed = { has: () => true, get: path => readFiles(files.get(path), () => readFileOf(texts.get(path))) }
    return { commit, texts, documents: roots.filter(root => texts.has(root)).map(root => paperVersion({ commit, files, texts, roots: [root], parsed })) }
  })
}

/** Its documents without their text, which is all a mark made on it needs. Two documents can share a file and print it differently, so each is its own. */
export const readMarkedVersion = (repoDir, commit, roots) => versions([repoDir, commit, ...roots].join('\0'), async () =>
  (await readPaperVersion(repoDir, commit, roots)).documents.map(({ texts: _, ...version }) => version))

const group = sentences => {
  const groups = new Map()
  for (const sentence of sentences) {
    if (!groups.has(sentence.key)) groups.set(sentence.key, [])
    groups.get(sentence.key).push(sentence)
  }
  return groups
}

// Every mark is run forward to the same version, so the last one's groups are kept.
let grouped = {}
const groupsNow = version => (grouped.version === version ? grouped : grouped = { version, groups: group(version.sentences) }).groups

/**
 * Which sentence of `old` each sentence of `current` is, by index, or null.
 *
 * A sentence that is there once in both is itself, wherever it went. One that
 * is there more often is told apart by what is around it: it has to sit
 * against a sentence already told apart, on the same side in both. Two places
 * claiming the same old sentence leave neither with it. An equation whose own
 * sentence has changed since can still sit against the same words of it.
 */
export function sameSentences(old, current) {
  if (!same.has(current)) same.set(current, new WeakMap())
  if (!same.get(current).has(old)) same.get(current).set(old, findSame(old, current))
  return same.get(current).get(old)
}

const same = new WeakMap()

function findSame(old, current) {
  const before = group(old.sentences), now = groupsNow(current)
  const origin = Array(current.sentences.length).fill(null)
  const taken = new Map()
  const pending = []
  for (const [key, here] of now) {
    const there = before.get(key)
    if (!there) continue
    if (here.length === 1 && there.length === 1) { origin[here[0].index] = there[0].index; taken.set(there[0].index, here[0].index) } else pending.push(...here)
  }
  const beside = (version, sentence, step) => version.byFile.get(sentence.file)[sentence.at + step] ?? null
  const byNeighbours = sentence => {
    const wanted = new Set()
    for (const step of [-1, 1]) {
      const neighbour = beside(current, sentence, step)
      if (!neighbour || origin[neighbour.index] === null) continue
      const there = beside(old, old.sentences[origin[neighbour.index]], -step)
      if (there?.key === sentence.key && !taken.has(there.index)) wanted.add(there.index)
    }
    return wanted
  }
  const byWordsBeside = sentence => new Set(!sentence.display ? [] : before.get(sentence.key)
    .filter(there => !taken.has(there.index) && [-1, 1].some(step => { const words = beside(current, sentence, step); return words?.telling && words.own === beside(old, there, step)?.own }))
    .map(({ index }) => index))
  let left = pending, told = byNeighbours
  while (left.length) {
    const claims = new Map()
    for (const sentence of left) {
      const wanted = told(sentence)
      if (wanted.size !== 1) continue
      const [index] = wanted
      claims.set(index, [...claims.get(index) ?? [], sentence])
    }
    let found = 0
    for (const [index, claimants] of claims) {
      if (claimants.length !== 1) { taken.set(index, null); continue }
      origin[claimants[0].index] = index
      taken.set(index, claimants[0].index)
      found++
    }
    if (!found && told === byWordsBeside) break
    told = found ? byNeighbours : byWordsBeside
    left = left.filter(sentence => origin[sentence.index] === null)
  }
  return origin
}

const APPROVES = new Set(['approved'])
const CLEARS = new Set(['unchecked'])

/** The sentences of its own version a mark covers: `whole` those entirely in it, `touched` those any part of is. */
function covered(mark, version) {
  const whole = new Set(), touched = new Set()
  if (mark.whole) {
    const files = mark.files ? new Set(mark.files) : null
    for (const { index, file } of version.sentences) if (!files || files.has(file)) { whole.add(index); touched.add(index) }
    return { whole, touched }
  }
  const byFile = new Map()
  for (const [file, from, to] of mark.spans ?? []) byFile.set(file, [...byFile.get(file) ?? [], [from, to]])
  for (const [file, spans] of byFile) {
    for (const sentence of version.byFile.get(file) ?? []) {
      if (!spans.some(([start, end]) => sentence.from < end && sentence.to > start)) continue
      if (someWord(sentence, (from, to) => spans.some(([start, end]) => from < end && to > start))) touched.add(sentence.index)
      if (!someWord(sentence, (from, to) => !spans.some(([start, end]) => from >= start && to <= end))) whole.add(sentence.index)
    }
  }
  return { whole, touched }
}

/**
 * The state of every sentence of `current` after `marks`, oldest first.
 * `versionOf(commit)` gives the version a mark was made on, or a list with one
 * for each document of it: text approved in any of them is. The answer has one
 * entry per sentence, `{ status, marks }` or null, and `breaks`: the sentences
 * that have a break before them, because what used to be there is gone.
 */
export function runForward(marks, versionOf, current) {
  const state = Array(current.sentences.length).fill(null)
  const matches = new Map()
  const matched = version => {
    if (!matches.has(version)) matches.set(version, version === current ? current.sentences.map(({ index }) => index) : sameSentences(version, current))
    return matches.get(version)
  }
  const now = groupsNow(current)
  const documentsOf = mark => [versionOf(mark.approvedAtCommit) ?? []].flat()
  marks.forEach((mark, number) => documentsOf(mark).forEach(version => {
    const { whole, touched } = covered(mark, version)
    const origin = matched(version)
    if (!CLEARS.has(mark.status)) {
      // With every old copy of a sentence covered, and no more copies now than
      // then, each of them is covered whichever it is.
      const before = group(version.sentences)
      for (const sentence of current.sentences) {
        const there = origin[sentence.index] !== null ? [version.sentences[origin[sentence.index]]]
          : (before.get(sentence.key)?.length ?? 0) >= now.get(sentence.key).length ? before.get(sentence.key) : []
        if (!there.length || !there.every(({ index }) => whole.has(index))) continue
        if (!there.every(({ prints }) => sentence.prints.every(print => prints.includes(print)))) continue
        const was = state[sentence.index]
        if (was?.status !== mark.status) state[sentence.index] = { status: mark.status, marks: [number] }
        else if (was.marks.at(-1) !== number) was.marks.push(number)
      }
    }
    if (APPROVES.has(mark.status)) return
    // Taking approval away reaches further than giving it: every copy it could mean.
    const lost = new Set([...touched].map(index => version.sentences[index].key))
    const claimed = new Set(origin.filter(index => index !== null))
    for (const sentence of current.sentences) {
      if (!lost.has(sentence.key)) continue
      const from = origin[sentence.index]
      const hit = from !== null ? touched.has(from) : version.sentences.some(({ key, index }) => key === sentence.key && touched.has(index) && !claimed.has(index))
      if (hit && (CLEARS.has(mark.status) || state[sentence.index]?.status !== mark.status)) state[sentence.index] = null
    }
  }))
  const breaks = new Set()
  const adjoined = (left, right, number) => documentsOf(marks[number]).some(version => {
    const origin = matched(version)
    const [a, b] = [left, right].map(sentence => sentence && (origin[sentence.index] === null ? null : version.sentences[origin[sentence.index]]))
    if (!left) return b?.at === 0
    if (!right) return !!a && a.at === version.byFile.get(a.file).length - 1
    return !!a && !!b && a.file === b.file && b.at === a.at + 1
  })
  for (const own of current.byFile.values()) for (let i = 0; i <= own.length; i++) {
    const left = own[i - 1], right = own[i]
    const sides = [left, right].filter(Boolean)
    if (!sides.length || !sides.every(({ index }) => state[index])) continue
    if (!sides.every(({ index }) => state[index].marks.some(number => adjoined(left, right, number)))) breaks.add(right?.index ?? `end:${left.file}`)
  }
  return { state, breaks }
}

/** 1-based line of an offset in a text. */
export function lineCounter(text) {
  const starts = [0]
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1)
  return offset => {
    let low = 0, high = starts.length
    while (high - low > 1) { const middle = (low + high) >> 1; if (starts[middle] <= offset) low = middle; else high = middle }
    return low + 1
  }
}

/**
 * The answers for a paper's documents as one: `{ version, answer }` each. Text
 * approved in some documents that print it but not in others says in which, as
 * its state's `only`.
 */
export function together(documents) {
  const byFile = new Map(), sentences = [], state = [], breaks = new Set()
  for (const file of new Set(documents.flatMap(({ version }) => [...version.byFile.keys()]))) {
    const places = new Map()
    for (const { version, answer } of documents) for (const sentence of version.byFile.get(file) ?? []) {
      places.set(sentence.from, [...places.get(sentence.from) ?? [], { sentence, root: version.roots[0], now: answer.state[sentence.index], broken: answer.breaks.has(sentence.index) }])
    }
    byFile.set(file, [...places].sort(([a], [b]) => a - b).map(([, seen], at) => {
      const index = sentences.length
      const sentence = { ...seen[0].sentence, at, index }
      const best = seen.find(({ now }) => now?.status === 'approved')?.now ?? seen.find(({ now }) => now)?.now ?? null
      const same = seen.filter(({ now }) => (now?.status ?? null) === (best?.status ?? null))
      sentences.push(sentence)
      state.push(best && { ...best, ...(same.length < seen.length && { only: same.map(({ root }) => root).join(', ') }) })
      if (seen.some(({ broken }) => broken)) breaks.add(index)
      return sentence
    }))
  }
  return { version: { ...documents[0].version, roots: documents.flatMap(({ version }) => version.roots), byFile, sentences }, answer: { state, breaks } }
}

/** Runs of sentences in the same state, per file: `{ file, startLine, endLine, from, to, status, marks }`. */
export function stretches(current, { state, breaks }) {
  const runs = []
  for (const [file, own] of current.byFile) {
    const line = lineCounter(current.texts.get(file))
    for (const sentence of own) {
      const now = state[sentence.index], status = now?.status ?? null
      const last = runs.at(-1)
      if (last?.file === file && last.status === status && last.only === now?.only && !breaks.has(sentence.index)) {
        last.to = sentence.to; last.endLine = line(sentence.to - 1)
        for (const number of now?.marks ?? []) if (!last.marks.includes(number)) last.marks.push(number)
      } else runs.push({ file, startLine: line(sentence.from), endLine: line(sentence.to - 1), from: sentence.from, to: sentence.to, status, ...(now?.only && { only: now.only }), marks: [...now?.marks ?? []] })
    }
  }
  return runs
}
