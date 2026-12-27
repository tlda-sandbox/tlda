/**
 * What the history scrubber says about the version showing: click it to type a
 * name, a short hash or a date and go there. The two small buttons beside it
 * name this version, and keep the scrubber to the versions that have names.
 */
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { stopEventPropagation } from 'tldraw'
import type { ShadowVersion } from '../historyStore'
import { findVersions, namesOf, type VersionHistory } from '../historyVersions'
import { timeShort } from '../../shared/time-short.mjs'

const SHOWN = 8

const Tag = ({ stacked = false }) => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
    {stacked && <path d="M8.2 2L14.6 8.4L11.4 11.6" />}
    <path d={stacked ? 'M1.6 3.4H6.4L11.6 8.6L7 13.2L1.6 7.8Z' : 'M2 2.4H8L14 8.4L8.4 14L2 7.6Z'} />
    <circle cx={stacked ? 4.4 : 5} cy={stacked ? 6.1 : 5.4} r="1" fill="currentColor" stroke="none" />
  </svg>
)

export function VersionLabel({ children, version, history, tagsError, namedOnly, onPick, onNamedOnly, onName, onUnname }: {
  children: ReactNode
  version: ShadowVersion | null
  history: VersionHistory | null
  tagsError?: string | null
  namedOnly: boolean
  onPick: (version: ShadowVersion) => void
  onNamedOnly: (namedOnly: boolean) => void
  onName: (name: string) => Promise<void>
  onUnname: (name: string) => Promise<void>
}) {
  const [typing, setTyping] = useState<'find' | 'name' | null>(null)
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const box = useRef<HTMLSpanElement>(null)
  const open = (next: 'find' | 'name' | null) => { setTyping(next); setText(''); setProblem(null) }

  const isBuild = !!history?.builds.some(build => build.hash === version?.hash)
  const names = namesOf(history, version?.hash)
  const found = typing === 'find' && history ? findVersions(text, history) : []
  const any = !!history?.names.length
  const attempt = (change: Promise<void>) => { setProblem(null); change.then(() => open(null), error => setProblem(error instanceof Error ? error.message : String(error))) }
  const pick = (chosen: ShadowVersion) => { onPick(chosen); open(null) }

  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation()
    if (event.key === 'Escape') open(null)
    if (event.key !== 'Enter') return
    if (typing === 'find' && found[0]?.version && text.trim()) pick(found[0].version)
    if (typing === 'name' && text.trim()) attempt(onName(text))
  }

  return (
    <span ref={box} className="shadow-scrubber-version" onBlur={event => { if (!box.current?.contains(event.relatedTarget)) open(null) }}
      // Safari takes the focus away for a click on a button, which would close this first.
      onMouseDown={event => { if (typing && (event.target as Element).tagName !== 'INPUT') event.preventDefault() }}>
      {typing ? (
        <input
          className="shadow-scrubber-label shadow-scrubber-entry"
          autoFocus
          value={text}
          onChange={event => { setText(event.target.value); setProblem(null) }}
          onKeyDown={keyDown}
          onPointerDown={stopEventPropagation}
          placeholder={typing === 'find' ? 'Name, hash or date' : 'Name this version'}
          aria-label={typing === 'find' ? 'Go to a version by its name, hash or date' : 'Name this version'}
          autoCapitalize="off" autoCorrect="off" spellCheck={false}
        />
      ) : (
        <button type="button" className="shadow-scrubber-label" disabled={!history} onClick={() => open('find')} title="Click to go to a version by its name, hash or date">
          {children}
        </button>
      )}
      <button
        type="button"
        className={`shadow-scrubber-realign${names.length ? ' active' : ''}`}
        disabled={!isBuild}
        onClick={() => open(typing === 'name' ? null : 'name')}
        aria-expanded={typing === 'name'}
        aria-label="Name this version"
        title={!isBuild ? 'Only builds can be named' : names.length ? `Named ${names.map(({ name }) => name).join(', ')}` : 'Name this version'}
      ><Tag /></button>
      <button
        type="button"
        className={`shadow-scrubber-realign${namedOnly ? ' active' : ''}`}
        disabled={!any && !namedOnly}
        onClick={() => onNamedOnly(!namedOnly)}
        aria-pressed={namedOnly}
        aria-label="Named versions only"
        title={!any ? 'No version has a name yet' : namedOnly ? 'Go through every build' : 'Go through named versions only'}
      ><Tag stacked /></button>

      {typing && (problem || typing === 'find' || names.length > 0) && (
        <span className="shadow-scrubber-found">
          {problem && <span role="alert" className="shadow-scrubber-note">{problem}</span>}
          {typing === 'find' && found.slice(0, SHOWN).map(({ version, name }, i) => (
            <button type="button" key={`${version?.hash}-${name ?? i}`} disabled={!version} onClick={() => version && pick(version)}>
              {name && <b>{name}</b>}
              <span>{version ? timeShort(version.timestamp) : 'no version here has its text'}</span>
              {version && <code>{version.hash.slice(0, 7)}</code>}
            </button>
          ))}
          {typing === 'find' && found.length > SHOWN && <span className="shadow-scrubber-note">{found.length - SHOWN} more; keep typing</span>}
          {typing === 'find' && !found.length && <span className="shadow-scrubber-note">{text.trim() ? `No version matches “${text.trim()}”` : 'No version has a name yet. Type a hash or a date.'}</span>}
          {typing === 'find' && tagsError && <span className="shadow-scrubber-note">{tagsError}</span>}
          {typing === 'name' && names.map(({ name, by, at, inCheckout }) => (
            <button type="button" key={name} disabled={inCheckout} title={inCheckout ? undefined : `Take the name “${name}” off this version`} onClick={() => attempt(onUnname(name))}>
              <b>{name}</b>
              <span>{inCheckout ? "a tag in the checkout's Git" : [by, at && timeShort(at)].filter(Boolean).join(', ')}</span>
              {!inCheckout && <code>remove</code>}
            </button>
          ))}
        </span>
      )}
    </span>
  )
}
