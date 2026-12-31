/** The printed length of a document, as `view` and `tlda project printed` report it. */
const pages = value => `${value} page${value === 1 ? '' : 's'}`

export function printedOutlineMarkdown({ project, target, targets, pdf, revision, versionTimestamp, readerPages, buildStatus, printed, savedAt }) {
  if (savedAt) return `Saved PDF for ${project} (${target}), dated ${savedAt}. Its source revision is unknown.\n\nPDF: ${pdf}`
  const lines = [`Printed length: ${project} (${target})`]
  if (revision) {
    const builtAt = Number.isFinite(versionTimestamp) ? `, built ${new Date(versionTimestamp).toISOString()}` : ''
    lines.push(`Revision ${revision}${builtAt}.`)
  }
  if (!printed || printed.error) {
    lines.push('', `The PDF compiled, but its sections could not be measured: ${printed?.error || 'no measurement was recorded'}.`)
  } else {
    const references = printed.sections.find(section => section.kind === 'references')
    const appendix = printed.sections.find(section => section.kind === 'appendix')
    const rest = [references && `references start on page ${references.page}`, appendix && `appendix starts on page ${appendix.page}`].filter(Boolean)
    lines.push('', `${pages(printed.pages)} in print${rest.length ? `; main text ${pages(printed.bodyLength)}; ${rest.join('; ')}` : ''}.`)
    if (readerPages && readerPages !== printed.pages) lines.push(`The reader shows ${readerPages}: its pages are typeset separately, so go by the printed count.`)
    if (printed.sections.length) {
      lines.push('', 'Length is in printed pages, from the heading to the next one at its level; figures count where they landed.', '', '| Starts on | Length | Section | Source |', '| --- | --- | --- | --- |')
      const top = Math.min(...printed.sections.filter(section => section.kind !== 'references').map(section => section.rank))
      for (const section of printed.sections) {
        const indent = '\u2003'.repeat(Math.max(0, section.rank - top))
        const title = section.title.replace(/\|/g, '\\|')
        lines.push(`| ${section.page} | ${section.length.toFixed(2)} | ${indent}${title}${section.kind === 'appendix' && section.rank === top ? ' (appendix)' : ''} | ${section.file ? `${section.file}:${section.line}` : ''} |`)
      }
    }
  }
  lines.push('', `PDF: ${pdf}`)
  if (buildStatus === 'building') lines.push('A newer save is still building.')
  if (targets.length > 1) lines.push(`Other documents here: ${targets.filter(other => other !== target).join(', ')}. Name one with file.`)
  return lines.join('\n')
}
