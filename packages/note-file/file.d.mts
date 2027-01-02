export interface NoteFileParts { style: string; css: string; fonts: Record<string, string>; math(html: string): string }
export function writeNoteFile(note: { markdown: string; pictures?: Map<string, string>; diagrams?: Map<string, string>; parts: NoteFileParts; load?: { src: string; integrity: string } | null; tidy?: (html: string) => string }): string
export function isNoteFile(text: string): boolean
export function readNoteFile(text: string): { markdown: string; pictures: Map<string, string>; which: { id: string; version: string } | null }
