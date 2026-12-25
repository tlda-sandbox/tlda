import { SvgPageShapeUtilBase } from '../document-pages/SvgPageView'
import { themedPageSvg } from '../document-pages/svgPageThemed'
import { appReaderHost, loadSvgPageText } from './appReaderHost'

/** The app's typeset page: the shared page view (src/document-pages), with the app as its host. */
export class SvgPageShapeUtil extends SvgPageShapeUtilBase {
  readonly host = appReaderHost

  // The page file as one image. Without this an export copies the style of every
  // glyph run on the page, seconds of a frozen tab, and a page away from the
  // reader's view comes out blank.
  async toSvg(shape: { id: string; props: { w: number; h: number; pageIndex: number; compareRef?: string; compareHash7?: string } }) {
    const { w, h, pageIndex } = shape.props
    const text = await loadSvgPageText(this.editor, shape)
    if (!text) throw new Error(`page ${pageIndex + 1} could not be loaded`)
    const theme = getComputedStyle(this.editor.getContainer())
    const themed = themedPageSvg(text, {
      ink: theme.getPropertyValue('--text-bright'),
      paper: theme.getPropertyValue('--tlda-canvas-background'),
      dark: document.documentElement.dataset.theme === 'dark',
    })
    return <image width={w} height={h} href={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(themed)}`} />
  }
}
