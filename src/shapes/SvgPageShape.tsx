import { SvgPageShapeUtilBase } from '../document-pages/SvgPageView'
import { appReaderHost } from './appReaderHost'

/** The app's typeset page: the shared page view (src/document-pages), with the app as its host. */
export class SvgPageShapeUtil extends SvgPageShapeUtilBase {
  readonly host = appReaderHost
}
