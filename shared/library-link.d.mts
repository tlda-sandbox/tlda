export interface LibraryLinkTarget {
  project: string
  file: string
  itemId: string | null
}

export function isLibrarySourceExtension(file: string): boolean
export function isLibraryCandidateFile(file: string): boolean
export function pickDefaultLibraryFile(files: string[], hostDeckFile?: string, isDeck?: boolean): string
export function libraryLinkTarget(href: string, base: string): LibraryLinkTarget | null
export function buildLibraryLinkHref(input: { project: string; file: string; itemId?: string | null }): string
