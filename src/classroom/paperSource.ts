import { FILES_BASE, fetchManifest } from '../pageSource'
import type { SvgPage } from '../loaders/types'

// A published paper's own files, read relative to its snapshot.
export interface PaperPage { file: string; width: number; height: number; views?: [string, number, number][] }
interface PaperTarget { texBase: string; pages: number }
export interface PaperHeading { title: string; level: 'section' | 'subsection' | 'subsubsection'; page: number; y: number }
export interface PaperReference { page: number; name?: string; top?: number; height?: number }
export interface PaperSection extends PaperPage { target: string; page: number | null; entries: NonNullable<SvgPage['paperLeanEntries']> }
export interface Paper { project: string; title: string; targets: PaperTarget[]; revision: string; pages: PaperPage[]
  references: Record<string, Record<string, PaperReference>>; destinations: Record<string, PaperReference>
  contents: PaperHeading[]; sections: PaperSection[] }

/**
 * Why a cited range cannot be shown as exact against the cited file's text, or
 * null when it can. A final newline ends the last line rather than starting
 * another, so a three-line file ending in a newline has lines 1-3.
 */
export function citedRangeFault(entry: { path: string; startLine: number; endLine: number }, text: string): string | null {
  const lastLine = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
  if (entry.startLine < 1 || entry.startLine > entry.endLine || entry.endLine > lastLine)
    return `The paper cites lines ${entry.startLine}–${entry.endLine} of ${entry.path}, which has ${lastLine} lines; the citation is not shown as exact.`
  return null
}

export const fileUrl = (path: string) => `${FILES_BASE}${path.split('/').map(encodeURIComponent).join('/')}`

export async function fetchText(path: string, signal?: AbortSignal) {
  const response = await fetch(fileUrl(path), { signal, redirect: 'error' })
  if (!response.ok) throw new Error(`The published file ${path} returned HTTP ${response.status}.`)
  return response.text()
}

export async function openPaper(signal: AbortSignal): Promise<Paper> {
  const [documents, manifest, listed] = await Promise.all([
    fetchManifest(), fetchText('document-manifest.json', signal).then(JSON.parse), fetchText('references.json', signal).then(JSON.parse),
  ])
  const names = Object.keys(documents)
  if (names.length !== 1) throw new Error('This published paper does not name one document.')
  const record = documents[names[0]] as { title?: string; targets?: PaperTarget[]; sourceRevision?: string; leanSections?: string }
  if (manifest?.view?.kind !== 'svg-pages' || !Array.isArray(manifest.pages)) throw new Error('This publication is not a paged paper.')
  const targets = record.targets
  if (!targets?.length || targets.reduce((n, t) => n + t.pages, 0) !== manifest.pages.length) {
    throw new Error(`The published targets do not account for the ${manifest.pages.length} pages in this paper.`)
  }
  const sections: PaperSection[] = record.leanSections ? JSON.parse(await fetchText(record.leanSections, signal)) : []
  return { project: names[0], title: record.title || names[0], targets, revision: record.sourceRevision || '',
    pages: manifest.pages, contents: manifest.contents ?? [], destinations: manifest.destinations ?? {},
    references: targets.length === 1 ? { [targets[0].texBase]: listed } : listed, sections }
}
