import { HTML_PAGE_FORMATS } from '../shared/document-formats.mjs'

const svgReloadGeneration = new WeakMap<object, number>()

// An initial page fetch and its deferred text extraction can both outlive
// a rebuild. Only a reload of this editor supersedes them.
export function svgLoadGuard(editor: { readonly isDisposed: boolean }, phase: 'initial' | 'reload') {
  const generation = (svgReloadGeneration.get(editor) ?? 0) + (phase === 'reload' ? 1 : 0)
  if (phase === 'reload') svgReloadGeneration.set(editor, generation)
  return () => !editor.isDisposed && generation === (svgReloadGeneration.get(editor) ?? 0)
}

export function fetchDocumentSvgPages<TEditor, TDocument extends { format?: string }>(
  editor: TEditor,
  document: TDocument,
  fetchSvgPages: (editor: TEditor, document: TDocument) => unknown,
): boolean {
  if (HTML_PAGE_FORMATS.has(document.format || '') || ['png', 'slides'].includes(document.format || '')) {
    return false
  }
  void fetchSvgPages(editor, document)
  return true
}
