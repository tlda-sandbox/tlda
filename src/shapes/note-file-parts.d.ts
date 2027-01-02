declare module 'virtual:note-file-parts' {
  /** `notebook` is the one that the files of this build load, wherever it is served. */
  const parts: Omit<import('../../packages/note-file/file.mjs').NoteFileParts, 'math'> & { notebook: { version: string; integrity: string } }
  export default parts
}
