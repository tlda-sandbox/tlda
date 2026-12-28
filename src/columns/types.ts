import type { Editor } from 'tldraw'
import type { ShadowVersion } from '../historyStore'
import type { SvgDocument } from '../svgDocumentLoader'

export type SideColumnMode = 'whole-version' | 'edits' | 'lean'

export interface SideColumnSpec {
  id: string
  mode: SideColumnMode
  x: number
  yOffset: number
  width: number
  version?: ShadowVersion | null
}

export interface EditsColumnHostProps {
  editor: Editor
  projectName: string
  document: SvgDocument
  column: SideColumnSpec
  openVersionRefs: string[]
  wholeDocDiffVisible: boolean
  onColumnDragPosition: (x: number, y: number) => void
  onClose: () => void
}
