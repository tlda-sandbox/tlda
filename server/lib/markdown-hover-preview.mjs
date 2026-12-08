import { readFile } from 'node:fs/promises'
import { renderMarkdownColumnHtml } from './build-markdown.mjs'
import { injectStandaloneQmdCss, isQmdFile, prepareStandaloneQmdForMarkdown } from './standalone-qmd.mjs'

export const NOTE_PREVIEW_FILE_RE = /\.(md|markdown|qmd)$/i

export function renderMarkdownHover(source, file) {
  if (!NOTE_PREVIEW_FILE_RE.test(file)) throw Object.assign(new Error('Markdown preview requires a Markdown or Quarto (.qmd) file'), { status: 400 })
  if (isQmdFile(file)) {
    const prepared = prepareStandaloneQmdForMarkdown(source, file)
    return injectStandaloneQmdCss(renderMarkdownColumnHtml({ source: prepared.markdown, title: prepared.title, isTaskDoc: false }))
  }
  return renderMarkdownColumnHtml({ source, title: file.split('/').pop(), isTaskDoc: false })
}

export async function readMarkdownHover(file) {
  if (!NOTE_PREVIEW_FILE_RE.test(file)) throw Object.assign(new Error('Markdown preview requires a Markdown or Quarto (.qmd) file'), { status: 400 })
  return renderMarkdownHover(await readFile(file, 'utf8'), file)
}
