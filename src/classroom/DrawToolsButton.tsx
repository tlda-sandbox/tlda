import { useEditor } from 'tldraw'

/** On a phone the drawing tools lie over the homework's words, so they wait behind this button. */
export function DrawToolsButton({ out, onChange }: { out: boolean; onChange: (out: boolean) => void }) {
  const editor = useEditor()
  const label = out ? 'Put the drawing tools away' : 'Draw'
  return <button type="button" className="classroom-draw-tools" title={label} aria-label={label} aria-expanded={out}
    onClick={() => { editor.setCurrentTool(out ? 'select' : 'draw'); onChange(!out) }}>
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d={out ? 'm4 4 8 8M12 4l-8 8' : 'M3 13l.8-3.2L11 2.6l2.4 2.4-7.2 7.2zM9.4 4.2l2.4 2.4'} /></svg>
  </button>
}
