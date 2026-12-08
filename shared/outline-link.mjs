// The link that hands someone an outline in place of a document to read:
//   /?project=NAME&outline=FILE[&section=TITLE|LABEL|INDEX][&depth=1..5]
// FILE is the project-relative .tex, .md or .qmd source.

/**
 * @param {string} href
 * @param {string} base The page the link is on; only a link to this origin's workspace is an outline link.
 * @returns {{ project: string, file: string, section?: string, depth?: number } | null}
 */
export function outlineLinkTarget(href, base) {
  let url, origin
  try { url = new URL(href, base); origin = new URL(base).origin } catch { return null }
  const project = url.searchParams.get('project')
  const file = url.searchParams.get('outline')
  if (url.origin !== origin || url.pathname !== '/' || !project || !file) return null
  const section = url.searchParams.get('section')
  const depth = Number(url.searchParams.get('depth'))
  return {
    project, file,
    ...(section ? { section } : {}),
    ...(Number.isInteger(depth) && depth >= 1 && depth <= 5 ? { depth } : {}),
  }
}
