import { createContext } from 'react'
import type { Editor } from 'tldraw'

export function classroomReaderKey(documentKey: string, file: string) {
  return `classroom-reader:${documentKey}/${file}`
}

export const ClassroomNavigation = createContext<{
  anchor?: string
  // A deck has the size its publication declares; the frame does not follow
  // the height the deck reports, which only shrinks as the deck scales to fit.
  fixedSize?: { w: number; h: number }
  // The one page shape whose reading position is the page's address. A page
  // drawn beside it (a student's hand-in beside the solution) never writes it.
  addressShape?: string
  chapterKey?: string
  // Fit the camera to a chapter's text column (chapterCameraFit.ts). `placed`:
  // the camera is where the page put it for the heading it was opened at.
  initializeChapterCamera?: (editor: Editor, left: number, width: number, top: number, placed?: boolean) => void
  // What this page adds to its own frame once it has loaded; answers how to take it away.
  attachFrame?: (frame: HTMLIFrameElement) => () => void
  open: (source: string, path: string, anchor: string | null, title: string | null) => void
} | null>(null)
