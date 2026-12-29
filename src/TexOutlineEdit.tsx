import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { Compartment, EditorState, RangeSetBuilder, StateField, type Range, type Text } from '@codemirror/state'
import { foldGutter, foldKeymap, foldService } from '@codemirror/language'
import { markdownLanguage } from '@codemirror/lang-markdown'
import { Decoration, EditorView, hoverTooltip, keymap } from '@codemirror/view'
import { getCM } from '@replit/codemirror-vim'
import { createOutlineEditor } from './deckOutlineCodeMirror'
import { getVimMode, subscribeVimMode } from './vimMode'

const token = / \{#([\w:-]+)(?: \.(?:lead|locked))*\}$/
type Frame = { start: number; level: number; env?: string }

// A sentence that wraps continues under its own first word, so the left edge
// of every row still shows its depth.
const hang = (columns: number) => ({ style: `padding-left: calc(6px + ${columns}ch); text-indent: -${columns}ch` })

const hidden = Decoration.replace({})
const anchor = Decoration.mark({ class: 'cm-outline-id' })

// Use Markdown for inline styling only. Installing its fold service would
// offer list folds where the source outline has no children.
function inlineStyles(body: string) {
  const styles: Range<Decoration>[] = []
  markdownLanguage.parser.parse(body).iterate({ enter({ name, from, to }) {
    if (name === 'StrongEmphasis' || name === 'Emphasis' || name === 'InlineCode') {
      styles.push(Decoration.mark({ class: 'tex-outline-' + name }).range(from, to))
    } else if (name === 'EmphasisMark' || name === 'CodeMark') {
      styles.push(hidden.range(from, to))
    }
  } })
  return EditorView.decorations.of(Decoration.set(styles, true))
}

function indexRows(doc: Text, reading: boolean) {
  const folds = new Map<number, { from: number; to: number }>()
  const styles = new RangeSetBuilder<Decoration>()
  const stack: Frame[] = []
  let end = 0
  function finish(to: number) {
    const { start } = stack.pop()!
    const from = doc.lineAt(start).to
    if (to > from) folds.set(start, { from, to })
  }
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i)
    const { text } = line
    if (!text.trim()) continue
    if (/^ +\| /.test(text)) {
      styles.add(line.from, line.from, Decoration.line({ attributes: hang(text.indexOf('|') + 2) }))
      end = line.to
      continue
    }
    const close = /^<!-- end #(\w+) -->$/.exec(text)
    if (close && stack.some(f => f.env === close[1])) {
      while (stack.at(-1)?.env !== close[1]) finish(end)
      finish(line.to)
    } else {
      const row = /^( *)(#{1,4}|-) /.exec(text)
      if (!row) continue
      const heading = row[2] !== '-'
      const level = heading ? row[2].length : 5 + row[1].length / 2
      const id = token.exec(text)
      const env = heading && /^#### \\begin\s*\{/.test(text) ? id?.[1] : undefined
      while (stack.length && stack.at(-1)!.level >= level && !stack.at(-1)!.env && !env) finish(end)
      if (env) while (stack.length && stack.at(-1)!.level >= 5) finish(end)
      stack.push({ start: line.from, level, env })
      const lead = id?.[0].includes(' .lead')
      const cls = heading ? 'heading tex-outline-h' + level : level === 5 ? lead ? 'lead' : 'handle' : 'child'
      styles.add(line.from, line.from, Decoration.line({
        class: 'tex-outline-' + cls, attributes: hang(reading && heading ? 0 : row[0].length),
      }))
      if (reading && heading) styles.add(line.from, line.from + row[0].length, hidden)
      // The fold ends and source spans refer to the original document. In
      // editable TeX, keep the caret on both sides of an ID distinguishable.
      if (id) styles.add(line.from + id.index, line.to, reading ? hidden : anchor)
    }
    end = line.to
  }
  while (stack.length) finish(end)
  return { folds, styles: styles.finish() }
}

export interface TexOutlineSnapshot {
  body: string
  source: string
  spans: Record<string, [number, number]>
  sections: Array<{ value: string; rank: number; title: string }>
  meta: { project: string; file: string; expectedRevision: string | null; section: string | null; depth: number; lock: 'moves' | 'none' }
  /** Markdown, Quarto and live scratch files are read-only. */
  readOnly?: boolean
}

export function TexOutlineEdit({ snapshot, draft, onChange, readOnly, onClose }: {
  snapshot: TexOutlineSnapshot; draft: string; onChange: (value: string) => void; readOnly: boolean; onClose: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const editing = useRef(new Compartment())
  const body = useRef(draft)
  body.current = draft
  const useVim = useSyncExternalStore(subscribeVimMode, getVimMode)
  useLayoutEffect(() => {
    const reading = !!snapshot.readOnly
    const rowIndex = StateField.define({
      create: state => indexRows(state.doc, reading),
      update: (index, tr) => tr.docChanged ? indexRows(tr.newDoc, reading) : index,
      provide: field => EditorView.decorations.from(field, index => index.styles),
    })
    const editor = createOutlineEditor(host.current!, {
      doc: body.current, useVim, onChange, deckFormatting: false,
      extensions: [
        editing.current.of([]),
        reading && /\.(q?md)$/i.test(snapshot.meta.file) ? inlineStyles(body.current) : [],
        rowIndex,
        foldService.of((state, from) => state.field(rowIndex).folds.get(from) ?? null),
        foldGutter({ openText: '▾', closedText: '▸' }), keymap.of(foldKeymap),
        EditorView.contentAttributes.of({ tabindex: '0', 'aria-label': reading ? 'Outline' : 'Editable TeX outline' }),
        hoverTooltip((v, pos) => {
          let line = v.state.doc.lineAt(pos)
          while (line.number > 1 && /^ +\| /.test(line.text)) line = v.state.doc.line(line.number - 1)
          const id = token.exec(line.text)?.[1]
          if (!id || !Object.hasOwn(snapshot.spans, id)) return null
          const span = snapshot.spans[id]
          return { pos, create: () => {
            const dom = document.createElement('pre')
            dom.className = 'tex-outline-raw'
            dom.textContent = snapshot.source.slice(...span)
            return { dom }
          } }
        }),
      ],
    })
    view.current = editor
    return () => { view.current = null; editor.destroy() }
  }, [snapshot, useVim, onChange])
  useLayoutEffect(() => {
    view.current?.dispatch({ effects: editing.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]) })
  }, [readOnly, snapshot, useVim])
  useLayoutEffect(() => {
    const v = view.current
    if (v && v.state.doc.toString() !== draft) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: draft } })
  }, [draft])
  // The shared editor stops keydown at its content element. Let Vim see
  // Escape first in insert and visual mode, before it resets those flags.
  return <div className="tex-outline-editor" ref={host} onKeyDownCapture={e => {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing || !view.current) return
    const vim = getCM(view.current)?.state.vim
    if (vim?.insertMode || vim?.visualMode) return
    e.preventDefault()
    e.stopPropagation()
    onClose()
  }} />
}
