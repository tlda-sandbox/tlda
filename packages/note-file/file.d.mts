export interface NoteFileParts { style: string; opener: string; maker: string; css: string; fonts: Record<string, string>; math(html: string): string }
export function writeNoteFile(note: { markdown: string; start?: string; pictures?: Map<string, string>; diagrams?: Map<string, string>; parts: NoteFileParts; tidy?: (html: string) => string }): string
export function isNoteFile(text: string): boolean
export function readNoteFile(text: string): { markdown: string; pictures: Map<string, string>; start: string | null }
