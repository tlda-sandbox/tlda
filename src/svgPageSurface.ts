import { snapshotResources } from '../shared/html-snapshot-resources.mjs'

const { prefixSvgIds } = snapshotResources()
let nextFigureScope = 0
let nextPageFontScope = 0

/** Inline SVG shares both selectors and @font-face with every mounted page.
 * dvisvgm reuses class names and embeds only the glyphs used on that page.
 * Scope both before mounting, including when two versions are side by side. */
export function scopeSvgPageFonts(svg: SVGSVGElement | null): void {
  const style = svg?.querySelector('style')
  const css = style?.textContent
  if (!svg || !style || !css || !css.includes('@font-face')) return
  const families = new Set(Array.from(css.matchAll(/@font-face\s*\{\s*font-family:\s*([\w-]+);/g), m => m[1]))
  if (!families.size) return
  // dvisvgm places the Computer Modern negation slash on top of the
  // following relation. It has ink but zero advance. WebKit skips painting
  // an entire zero-width <text>, turning e.g. ≠ into =. Give this run a
  // trailing, unselectable hair space. Both glyph origins stay untouched.
  const slashClasses = new Set(Array.from(css.matchAll(/text\.([\w-]+)\s*\{font-family:cmsy\d+;/g), m => m[1]))
  if (slashClasses.size && svg.textContent?.includes('\ue036')) {
    for (const run of svg.querySelectorAll('text')) {
      if (run.textContent !== '\ue036' || !slashClasses.has(run.getAttribute('class') ?? '')) continue
      const spacer = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'tspan')
      spacer.setAttribute('aria-hidden', 'true')
      spacer.style.userSelect = 'none'
      spacer.textContent = '\u200a'
      run.append(spacer)
    }
  }
  const scope = 'tlda-page-' + ++nextPageFontScope
  svg.setAttribute('data-font-scope', scope)
  style.textContent = css
    .replace(/font-family:\s*([\w-]+);/g, (rule, family) =>
      families.has(family) ? 'font-family:' + scope + '-' + family + ';' : rule)
    .replace(/text\.[\w-]+(?=\s*\{)/g, selector => '[data-font-scope="' + scope + '"] ' + selector)
}

// Fonts embedded in a page load in milliseconds. This only bounds a browser
// that never reports one.
const PAGE_FONTS_WAIT_MS = 1500

/** Resolves once the fonts embedded in a mounted, scoped page can be painted. */
export async function pageFontsLoaded(svg: SVGSVGElement): Promise<void> {
  const scope = svg.getAttribute('data-font-scope')
  if (!scope) return
  // The page's faces join document.fonts when its style is applied.
  getComputedStyle(svg).fontFamily
  const faces = Array.from(svg.ownerDocument.fonts).filter(face => face.family.replace(/["']/g, '').startsWith(scope + '-'))
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.allSettled(faces.map(face => face.load())),
    new Promise(resolve => { timer = setTimeout(resolve, PAGE_FONTS_WAIT_MS) }),
  ])
  clearTimeout(timer)
}

const FONT_DATA = /(@font-face\s*\{[^}]*?base64,)[A-Za-z0-9+/=]+/g

/** Whether two builds of a page draw the same thing. Every build embeds fonts
 *  whose bytes differ, even on a page nothing changed on. */
export function sameSvgPage(a: string, b: string): boolean {
  return a === b || a.replace(FONT_DATA, '$1') === b.replace(FONT_DATA, '$1')
}

/** The page sizing shared by the writing SVG renderer and recorded readers. */
export function scaleSvgPage(svg: SVGSVGElement | null): void {
  if (!svg) return
  // patch-svg-images wraps each inline figure with its own clip. Cairo
  // starts glyph numbering over in every figure, even on the same page.
  for (const clip of svg.querySelectorAll('g > defs > clipPath[id^="figclip"]')) {
    const figure = clip.parentElement?.parentElement
    if (figure) prefixSvgIds(figure, 'tlda-figure-' + ++nextFigureScope)
  }
  svg.setAttribute('width', '100%')
  svg.setAttribute('height', '100%')
  svg.style.display = 'block'
}

/** A recording carries its SVG as an inert document, with the same sizing/fonts. */
export function recordedSvgPageHtml(text: string, ink: string): string {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml')
  const svg = parsed.documentElement
  if (svg.localName !== 'svg' || parsed.querySelector('parsererror')) throw new Error('The recorded page did not return an SVG document.')
  scaleSvgPage(svg as unknown as SVGSVGElement)
  // The existing snapshot sandbox is the execution boundary. These values
  // only style its document; the SVG's own font faces remain in that document.
  const color = ink.replace(/[<>{};]/g, '')
  return `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}svg{fill:${color}}</style></head><body>${svg.outerHTML}</body></html>`
}
