/**
 * A page's SVG carrying svgPageInk.css's theme rules itself, for drawing it as
 * an image, where the app's stylesheet can't reach. Keep the two in step.
 */
export function themedPageSvg(svg: string, { ink, paper, dark }: { ink: string; paper: string; dark: boolean }): string {
  const swap = (from: string, to: string) => ['fill', 'stroke'].map(paint =>
    `[${paint}="rgb(${from}, ${from}, ${from})"],[${paint}="rgb(${from},${from},${from})"]{${paint}:${to}}`).join('')
  const rules = `svg{fill:${ink}}${dark ? swap('0%', ink) + swap('100%', paper) : ''}`
  return svg.replace(/<svg\b[^>]*>/, root => `${root}<style>${rules}</style>`)
}
