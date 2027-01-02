// Stands in for @codemirror/lang-html, which Markdown's language pack pulls in
// (with the CSS and JavaScript parsers) to colour raw HTML. A notebook's prose
// has little of it, and those parsers were a quarter of the editor's size.
import { LanguageSupport, StreamLanguage } from '@codemirror/language'

const plain = StreamLanguage.define({ token(stream) { stream.skipToEnd(); return null } })
export const html = () => new LanguageSupport(plain)
export const htmlCompletionSource = () => null
