export interface PublishedBookMember { file: string; title?: string }

const BOOK_NAV_STYLE = `
nav.page-navigation.tlda-book-nav {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  margin-top: 48px;
  padding-top: 16px;
  border-top: 1px solid rgba(128, 128, 128, 0.25);
  font-size: 0.95rem;
}
nav.page-navigation.tlda-book-nav .nav-page { flex: 1 1 0; }
nav.page-navigation.tlda-book-nav .nav-page-next { text-align: right; }
nav.page-navigation.tlda-book-nav a.pagination-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  text-decoration: none;
  color: inherit;
}
nav.page-navigation.tlda-book-nav a.pagination-link:hover { text-decoration: underline; }
`.trim()

function ensureBookFooter(doc: Document): HTMLElement | null {
  const existing = doc.querySelector<HTMLElement>('nav.page-navigation')
  if (existing) return existing
  const host = doc.querySelector<HTMLElement>('main, article') || doc.body
  if (!host) return null
  if (!doc.getElementById('tlda-book-nav-style')) {
    const style = doc.createElement('style')
    style.id = 'tlda-book-nav-style'
    style.textContent = BOOK_NAV_STYLE
    ;(doc.head || doc.documentElement).appendChild(style)
  }
  const nav = doc.createElement('nav')
  nav.className = 'page-navigation tlda-book-nav'
  nav.setAttribute('aria-label', 'Book navigation')
  const prev = doc.createElement('div')
  prev.className = 'nav-page nav-page-previous'
  const next = doc.createElement('div')
  next.className = 'nav-page nav-page-next'
  nav.append(prev, next)
  host.appendChild(nav)
  return nav
}

/** Quarto's rendered footer can name neighbors from an older edition, or be absent on standalone reader chapters. */
export function updateBookFooter(doc: Document, current: string, book: readonly PublishedBookMember[], base: URL) {
  const index = book.findIndex(page => page.file === current)
  const existing = doc.querySelector<HTMLElement>('nav.page-navigation')
  if (index < 0 || book.length <= 1) {
    if (existing) existing.style.display = 'none'
    return
  }
  const footer = existing || ensureBookFooter(doc)
  if (!footer) return
  // The footer goes inside the page's text. A page is sized to the bottom of
  // its main text, in the reader as in the writing app, and Quarto puts its
  // footer after that text, where it would be cut off.
  const text = doc.querySelector<HTMLElement>('main, article')
  if (text && !text.contains(footer)) text.appendChild(footer)
  for (const [direction, offset] of [['previous', -1], ['next', 1]] as const) {
    const slot = footer.querySelector(`.nav-page-${direction}`)
    if (!slot) continue
    slot.replaceChildren()
    const member = book[index + offset]
    if (!member) continue
    const link = doc.createElement('a')
    link.className = 'pagination-link'
    link.href = new URL(member.file, base).href
    const label = doc.createElement('span')
    label.className = 'nav-page-text'
    label.textContent = member.title || member.file
    const arrow = doc.createElement('span')
    arrow.className = 'tlda-nav-arrow'
    arrow.setAttribute('aria-hidden', 'true')
    arrow.textContent = offset < 0 ? '←' : '→'
    if (offset < 0) link.append(arrow, ' ', label)
    else link.append(label, ' ', arrow)
    slot.append(link)
  }
  footer.style.display = ''
}
