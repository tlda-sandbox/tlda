import { useContext, useSyncExternalStore, type ReactNode } from 'react'
import { EditorContext } from 'tldraw'
import { getPref, setPref, subscribePref } from '../preferences'
import { getReadabilityProfile, setGlobalReadabilitySetting } from '../readabilityProfile'
import {
  applyThemeClass, getStoredFamily, getStoredScheme, setStoredFamily, setStoredScheme, subscribeFleetTheme,
  SCHEME_OPTIONS, THEME_FAMILY_OPTIONS, type ColorScheme,
} from '../hooks/useFleetTheme'
import { ZoneWidthThumbControl } from '../panels/TocTab'

/** Shown when every word of the panel's search names it, as testing's settings search does. */
function Subsection({ title, terms, query, children }: { title: string; terms: string; query: string; children: ReactNode }) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const text = `${title} ${terms}`.toLowerCase()
  if (!words.every(word => text.includes(word))) return null
  return <div className="prefs-subsection"><div className="prefs-subsection-title">{title}</div>{children}</div>
}

function Segments<T extends string>({ label, caption, value, options, onChange }: {
  label: string; caption?: string; value: T; options: ReadonlyArray<{ value: T; label: string }>; onChange: (value: T) => void
}) {
  return <div className="prefs-segment-row" role="group" aria-label={label}>
    {caption && <span>{caption}</span>}
    {options.map(option => <button key={option.value} type="button" className={`prefs-segment${value === option.value ? ' active' : ''}`}
      aria-pressed={value === option.value} onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>
}

const CUE_TRIGGERS = [{ value: 'click', label: 'Click' }, { value: 'hover', label: 'Hover' }] as const
const PREVIEW_TRIGGERS = [{ value: 'click', label: 'Click the eye' }, { value: 'hover', label: 'Hover the eye' }] as const

/**
 * The reader's settings in Classroom: testing's Appearance section and its
 * reading settings, and nothing that belongs to the fleet or to writing.
 * Only settings something in Classroom reads are offered; a control with no
 * reader would change nothing anyone can see.
 */
export function ClassroomSettings({ query = '', paper = false }: { query?: string; paper?: boolean }) {
  const editor = useContext(EditorContext)
  const scheme = useSyncExternalStore(subscribeFleetTheme, getStoredScheme)
  const family = useSyncExternalStore(subscribeFleetTheme, getStoredFamily)
  const cueSlides = useSyncExternalStore(subscribePref, () => getPref('cue-trigger-slides'))
  const cueChapters = useSyncExternalStore(subscribePref, () => getPref('cue-trigger-chapters'))
  const tocButton = useSyncExternalStore(subscribePref, () => getPref('toc-button-mode'))
  const tocCompact = useSyncExternalStore(subscribePref, () => getPref('toc-controls-compact'))
  const penToolWheel = useSyncExternalStore(subscribePref, () => getPref('pen-tool-wheel'))
  const linkPreview = useSyncExternalStore(subscribePref, () => getReadabilityProfile().linkPreview)
  const selectScheme = (next: ColorScheme) => {
    setStoredScheme(next)
    applyThemeClass(getStoredFamily(), next)
    editor?.user.updateUserPreferences({ colorScheme: next })
  }
  const selectFamily = (value: string) => {
    const next = THEME_FAMILY_OPTIONS.find(option => option.value === value)?.family ?? null
    setStoredFamily(next)
    applyThemeClass(next, getStoredScheme())
  }
  return <div className="doc-panel-content prefs-tab">
    <Subsection title="Color scheme" terms="appearance dark light system" query={query}>
      <Segments label="Color scheme" value={scheme} options={SCHEME_OPTIONS} onChange={selectScheme} />
    </Subsection>
    <Subsection title="Theme" terms="appearance colour color one fog warm power company" query={query}>
      <select aria-label="Theme" className="prefs-select" value={family ?? ''} onChange={event => selectFamily(event.target.value)}>
        {THEME_FAMILY_OPTIONS.map(option => <option key={option.value || 'one'} value={option.value}>{option.label}</option>)}
      </select>
    </Subsection>
    {!paper && <Subsection title="Step cues" terms="slides chapters click hover" query={query}>
      <Segments label="Slides: step cues by" caption="Slides" value={cueSlides} options={CUE_TRIGGERS} onChange={value => setPref('cue-trigger-slides', value)} />
      <Segments label="Chapters: step cues by" caption="Chapters" value={cueChapters} options={CUE_TRIGGERS} onChange={value => setPref('cue-trigger-chapters', value)} />
    </Subsection>}
    {paper && <Subsection title="Link previews" terms="lean eye click hover" query={query}>
      <Segments label="Link previews" value={linkPreview} options={PREVIEW_TRIGGERS} onChange={value => setGlobalReadabilitySetting('linkPreview', value)} />
    </Subsection>}
    <Subsection title="Table of contents" terms="toc button compact hover region" query={query}>
      <label className="prefs-check">
        <input type="checkbox" checked={tocButton} onChange={event => setPref('toc-button-mode', event.target.checked)} />
        <span>Open ToC with button</span>
      </label>
      {!paper && <label className="prefs-check">
        <input type="checkbox" checked={tocCompact} onChange={event => setPref('toc-controls-compact', event.target.checked)} />
        <span>Compact ToC controls</span>
      </label>}
      {!tocButton && <div className="prefs-zone-width-control">
        <span className="prefs-num-label">ToC hover region</span>
        <ZoneWidthThumbControl className="prefs-zone-width-slider" />
      </div>}
    </Subsection>
    <Subsection title="Pen" terms="tool circle wheel pencil hold" query={query}>
      <label className="prefs-check">
        <input type="checkbox" checked={penToolWheel} onChange={event => setPref('pen-tool-wheel', event.target.checked)} />
        <span>Tool circle on pen hold</span>
      </label>
    </Subsection>
  </div>
}
