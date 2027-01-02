import type { NoteFileParts } from './file.mjs'
export function buildNoteFileParts(): Promise<Omit<NoteFileParts, 'math'>>
