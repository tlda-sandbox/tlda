/**
 * Custom toolbar that renders tools in the exact order specified by FormatConfig,
 * with TLDraw's DefaultToolbar handling overflow/collapse when there isn't enough height.
 */
import {
  useTools,
  useActions,
  useEditor,
  useIsToolSelected,
  useTranslation,
  useValue,
  DefaultToolbar,
  TldrawUiToolbarButton,
  TldrawUiButtonIcon,
  preventDefault,
} from 'tldraw'
import { getFormatConfig } from '../formatConfig'

export function FormatToolbar({ format, toolIds }: { format?: string; toolIds?: readonly string[] }) {
  const tools = useTools()
  const fmt = getFormatConfig(format)

  return (
    <DefaultToolbar
      orientation="vertical"
      minItems={4}
      maxItems={8}
      minSizePx={200}
      maxSizePx={700}
    >
      {(toolIds ?? fmt.tools).map((toolId) => {
        const tool = tools[toolId]
        if (!tool) return null
        return (
          <ToolbarButton
            key={toolId}
            toolId={toolId}
            tool={tool}
          />
        )
      })}
      <ZoomToolbarButton />
    </DefaultToolbar>
  )
}

function ZoomToolbarButton() {
  const editor = useEditor()
  const zoom = useActions()['select-zoom-tool']
  const label = useTranslation()('action.select-zoom-tool')
  const active = useValue('zoom tool active', () => editor.isIn('zoom'), [editor])
  return (
    <TldrawUiToolbarButton
      data-testid="tools.zoom"
      data-value="zoom"
      aria-label={label}
      aria-pressed={active}
      title={label}
      type="tool"
      onClick={() => zoom.onSelect('toolbar')}
      onTouchStart={(e) => {
        preventDefault(e)
        zoom.onSelect('toolbar')
      }}
    >
      <TldrawUiButtonIcon icon="zoom-in" />
    </TldrawUiToolbarButton>
  )
}

function ToolbarButton({ toolId, tool }: {
  toolId: string
  tool: { id: string; icon: any; label: string; onSelect: (source: any) => void; kbd?: string }
}) {
  const isSelected = useIsToolSelected(tool)
  return (
    <TldrawUiToolbarButton
      data-testid={`tools.${toolId}`}
      data-value={toolId}
      aria-pressed={isSelected ? 'true' : 'false'}
      type="tool"
      title={tool.label}
      onClick={() => tool.onSelect('toolbar')}
      onTouchStart={(e) => {
        preventDefault(e)
        tool.onSelect('toolbar')
      }}
    >
      <TldrawUiButtonIcon icon={tool.icon} />
    </TldrawUiToolbarButton>
  )
}
