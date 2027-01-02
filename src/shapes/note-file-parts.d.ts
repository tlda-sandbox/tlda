declare module 'virtual:note-file-parts' {
  const parts: Omit<import('../../packages/note-file/file.mjs').NoteFileParts, 'math'>
  export default parts
}
