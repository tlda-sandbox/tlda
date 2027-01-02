import type { NoteFileParts } from './file.mjs'
export function withMath(parts: Omit<NoteFileParts, 'math'>): NoteFileParts
