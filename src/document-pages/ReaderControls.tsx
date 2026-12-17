import { useSyncExternalStore, type ComponentProps, type ComponentType, type ReactNode } from 'react'
import { useEditor } from 'tldraw'
import { LeanCircuit } from '../LeanCircuit'
import { LeanLinkNumbers } from '../LeanLinkNumbers'
import { getVisiblePaperLeanSections, subscribePaperLeanVisibility } from '../paperLeanVisibility'
import { isPhoneViewport } from '../phoneViewport'
import { PaperLeanTogglePill } from '../pills/PaperLeanTogglePill'
import { FormatToolbar } from '../toolbar/FormatToolbar'
import { PenHelperButtons } from '../toolbar/ToolbarComponents'
import './ReaderControls.css'

function PaperLinks() {
  const editor = useEditor()
  const visible = useSyncExternalStore(subscribePaperLeanVisibility, () => getVisiblePaperLeanSections(editor).length > 0)
  return <><LeanLinkNumbers />{visible && <LeanCircuit />}</>
}

// Phones use the corner controls. Tablets keep the toolbar, including when presenting.
const isPhone = isPhoneViewport()

export function readerComponents({ format, toolIds, ToolbarAccessory }: ComponentProps<typeof FormatToolbar> & {
  ToolbarAccessory?: ComponentType
}) {
  return {
    PageMenu: null, SharePanel: null, MainMenu: null, CursorChatBubble: null,
    Toolbar: () => isPhone ? null : <>
      <FormatToolbar format={format} toolIds={toolIds} />
      {ToolbarAccessory && <ToolbarAccessory />}
    </>,
    HelperButtons: () => <PenHelperButtons format={format} />,
    OnTheCanvas: PaperLinks,
  }
}

export function ReaderPills({ projectName, children, after }: {
  projectName: string
  children?: ReactNode
  after?: ReactNode
}) {
  return <div className="build-pills-row">
    {children}
    <PaperLeanTogglePill projectName={projectName} />
    {after}
  </div>
}
