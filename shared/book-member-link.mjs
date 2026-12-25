// Which project serves a course file, by the book's membership.
//
// A book member's page links its siblings course-relatively, as authored
// (`../chapters/chapter-calibration-binary.html`, `../decks/georgia-oct29.html`),
// and those links are right on the published site. In the app each member is
// its own project, so the same href resolved against the page's
// `/docs/<project>/` URL names the linking project, which does not hold the
// file. The book's membership is the only authority on which project owns a
// course file; the primary book is asked first. Only linked members count: an
// unbound or mismatched member has no page to open.
//
// One rule for both surfaces: the canvas's link click
// (`bookMemberLinkPath`, src/html-page-navigation-helpers.ts) and the
// server's miss-only redirect on `/docs/<project>/<file>`
// (server/lib/book-member-redirect.mjs).

const encodePath = path => path.split('/').map(encodeURIComponent).join('/')
const htmlOf = item => item.replace(/\.qmd$/, '.html')

function ownerIn(collections, coursePath) {
  const ordered = [...collections].sort((a, b) => Number(!!b.primary) - Number(!!a.primary))
  for (const collection of ordered) {
    const member = [...collection.members, ...(collection.decks || [])].find(m =>
      m.state === 'linked' && htmlOf(m.item) === coursePath)
    if (member) return member.name
  }
  // A homework's companion `-solutions.html` is built and served in the same
  // member project as its `.qmd` (`homework-06-solutions.html` lives in
  // `homework-06` beside `homework/homework-06.qmd`).
  if (coursePath.endsWith('-solutions.html')) {
    const base = coursePath.replace(/-solutions\.html$/, '.html')
    for (const collection of ordered) {
      const member = collection.members.find(m => m.state === 'linked' && htmlOf(m.item) === base)
      if (member) return member.name
    }
  }
  return null
}

/** Whether `collection` names `project` at all: as its owner, or as any member or deck, in any state. */
export function collectionNames(collection, project) {
  return collection.owner === project
    || [...(collection.members || []), ...(collection.decks || [])].some(member => member.name === project)
}

/** Whether `project` serves the primary book's index: the book itself, or the project its `index.qmd` is edited in. */
export function servesPrimaryIndex(collection, project) {
  return Boolean(collection.primary) && (collection.owner === project
    || collection.members.some(member => member.item === 'index.qmd' && member.name === project))
}

/**
 * `/docs/<owner>/<coursePath>` for the project the book says serves
 * `coursePath`, or null when no linked member owns it.
 *
 * A deck's reading page, `readers/<deck>.html`, belongs to that deck's project:
 * the deck publishes it as its reader companion.
 *
 * With `from`, only collections that name `from` are consulted, so a page
 * outside every book is never sent into one.
 * With `indexOwner`, the project serving the page the link is on, the primary
 * book's index also reaches a released archived deck.
 *
 * @param {string} coursePath
 * @param {readonly any[]} collections
 * @param {{ from?: string | null, indexOwner?: string | null }} [options]
 */
export function bookMemberDocPath(coursePath, collections, { from = null, indexOwner = null } = {}) {
  if (!coursePath || !/\.html$/i.test(coursePath)) return null
  const scope = from === null ? collections : collections.filter(collection => collectionNames(collection, from))
  const reader = coursePath.match(/^readers\/(.+\.html)$/)
  const owner = ownerIn(scope, reader ? reader[1] : coursePath)
  if (owner) return `/docs/${encodeURIComponent(owner)}/${encodePath(coursePath)}`
  if (reader || !indexOwner) return null
  // A released archived slide deck still has an index link. Its archive
  // stays out of ordinary membership and its reader has a separate path.
  const index = scope.find(collection => servesPrimaryIndex(collection, indexOwner))
  const retained = index?.members.find(member => member.retainedIndexSlide && htmlOf(member.item) === coursePath)
  return retained ? `/docs/${encodeURIComponent(retained.name)}/${encodePath(retained.retainedIndexSlide)}` : null
}
