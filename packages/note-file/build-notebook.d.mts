import type { NoteFileParts } from './file.mjs'
export function buildNoteNotebook(options?: { parts?: Omit<NoteFileParts, 'math'> | null }): Promise<{ version: string; integrity: string; files: Map<string, Uint8Array> }>
