/**
 * What the history scrubber says about the version showing: click it to type a
 * Git tag, a short hash or a date and go there. The small button beside it
 * keeps the scrubber to the versions that are tagged.
 */
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { stopEventPropagation } from 'tldraw'
import type { ShadowVersion } from '../historyStore'
import { findVersions, type VersionHistory } from '../historyVersions'
import { timeShort } from '../../shared/time-short.mjs'

const SHOWN = 8

export function VersionLabel({ children, history, tagsError, taggedOnly, onPick, onTaggedOnly }: {
  children: ReactNode
  history: VersionHistory | null
  tagsError?: string | null
  taggedOnly: boolean
  onPick: (version: ShadowVersion) => void
  onTaggedOnly: (taggedOnly: boolean) => void
}) {
  const [typing, setTyping] = useState(false)
  const [text, setText] = useState('')
  const box = useRef<HTMLSpanElement>(null)
  const open = (next: boolean) => { setTyping(next); setText('') }

  const found = typing && history ? findVersions(text, history) : []
  const any = !!history?.tags.length
  const pick = (chosen: ShadowVersion) => { onPick(chosen); open(false) }

  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation()
    if (event.key === 'Escape') open(false)
    if (event.key === 'Enter' && found[0]?.version && text.trim()) pick(found[0].version)
  }

  return (
    <span ref={box} className="shadow-scrubber-version" onBlur={event => { if (!box.current?.contains(event.relatedTarget)) open(false) }}
      // Safari takes the focus away for a click on a button, which would close this first.
      onMouseDown={event => { if (typing && (event.target as Element).tagName !== 'INPUT') event.preventDefault() }}>
      {typing ? (
        <input
          className="shadow-scrubber-label shadow-scrubber-entry"
          autoFocus
          value={text}
          onChange={event => setText(event.target.value)}
          onKeyDown={keyDown}
          onPointerDown={stopEventPropagation}
          placeholder="Tag, hash or date"
          aria-label="Go to a version by its Git tag, hash or date"
          autoCapitalize="off" autoCorrect="off" spellCheck={false}
        />
      ) : (
        <button type="button" className="shadow-scrubber-label" disabled={!history} onClick={() => open(true)} title="Click to go to a version by its Git tag, hash or date">
          {children}
        </button>
      )}
      <button
        type="button"
        className={`shadow-scrubber-realign${taggedOnly ? ' active' : ''}`}
        disabled={!any && !taggedOnly}
        onClick={() => onTaggedOnly(!taggedOnly)}
        aria-pressed={taggedOnly}
        aria-label="Tagged versions only"
        title={!any ? 'No version has an annotated Git tag yet' : taggedOnly ? 'Go through every build' : 'Go through tagged versions only (annotated Git tags)'}
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
          <path d="M8.2 2L14.6 8.4L11.4 11.6" />
          <path d="M1.6 3.4H6.4L11.6 8.6L7 13.2L1.6 7.8Z" />
          <circle cx={4.4} cy={6.1} r="1" fill="currentColor" stroke="none" />
        </svg>
      </button>

      {typing && (
        <span className="shadow-scrubber-found">
          {found.slice(0, SHOWN).map(({ version, name }, i) => (
            <button type="button" key={`${version?.hash}-${name ?? i}`} disabled={!version} onClick={() => version && pick(version)}>
              {name && <b>{name}</b>}
              <span>{version ? timeShort(version.timestamp) : 'no version here has its text'}</span>
              {version && <code>{version.hash.slice(0, 7)}</code>}
            </button>
          ))}
          {found.length > SHOWN && <span className="shadow-scrubber-note">{found.length - SHOWN} more; keep typing</span>}
          {!found.length && <span className="shadow-scrubber-note">{text.trim() ? `No version matches “${text.trim()}”` : 'Type a Git tag, a hash or a date.'}</span>}
          {tagsError && <span className="shadow-scrubber-note">{tagsError}</span>}
        </span>
      )}
    </span>
  )
}
