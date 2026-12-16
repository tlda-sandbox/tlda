import type { ComponentType, ReactNode } from 'react'
import type { Editor } from 'tldraw'

export interface DocumentControlState {
  editor: Editor | null
  defaultPlaybackPlacement: 'above' | 'here'
}

/** Application content rendered under the editor's existing providers. */
export interface DocumentControls {
  canvas: ReactNode
  ToolbarAccessory?: ComponentType
  beforePanels?: (state: DocumentControlState) => ReactNode
  pills: (state: DocumentControlState) => ReactNode
  afterPills: (state: DocumentControlState) => ReactNode
}
