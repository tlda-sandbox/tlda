import { useCallback, useEffect, useLayoutEffect, useRef, useState, type TouchEvent } from 'react'
import './VersionWheel.css'

type Entry = { key: string; hash: string; timestamp: number; text: string; href?: string }
type Save = { text: string; title: string; red: boolean }
const PENDING_ROW = ':pending-save'

function historyAnchor(list: HTMLDivElement, nextIndices: Map<string, number>) {
  const clipTop = list.getBoundingClientRect().top
  const firstBox = list.firstElementChild?.getBoundingClientRect()
  if (!firstBox?.height) return null
  const start = Math.max(0, Math.floor((clipTop - firstBox.top) / firstBox.height) - 1)
  for (let index = start; index < list.children.length; index++) {
    const row = list.children[index]
    const key = (row as HTMLElement).dataset.versionKey
    const nextIndex = key === undefined ? undefined : nextIndices.get(key)
    if (nextIndex === undefined) continue
    const box = row.getBoundingClientRect()
    if (box.bottom > clipTop) {
      return index !== nextIndex ? { key, offset: box.top - clipTop } : null
    }
  }
  return null
}

export function VersionWheel({ entries, active, onPick, save, onNearEnd }: {
  entries: Entry[]
  active: number
  onPick?: (index: number) => void
  save?: Save | null
  onNearEnd?: () => void
}) {
  const [hovering, setHovering] = useState(false)
  const [shown, setShown] = useState({ entries, save })
  const [scroll, setScroll] = useState({ firstVisible: 0, atTop: true })
  const [settled, setSettled] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const anchorRef = useRef<ReturnType<typeof historyAnchor>>(null)
  const touching = useRef(false)
  const moving = useRef(false)
  const deferred = useRef(false)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const view = onNearEnd ? shown : { entries, save }
  const readScroll = useCallback((list: HTMLDivElement, hasSave: boolean) => {
    const rowHeight = list.firstElementChild?.getBoundingClientRect().height ?? 0
    const top = Math.max(0, list.scrollTop)
    const firstVisible = rowHeight > 0 ? Math.max(0, Math.floor(top / rowHeight) - Number(hasSave)) : 0
    const atTop = top <= 0.5
    setScroll(previous => previous.firstVisible === firstVisible && previous.atTop === atTop
      ? previous : { firstVisible, atTop })
  }, [])

  const endScroll = () => {
    clearTimeout(idleTimer.current)
    moving.current = false
    if (!touching.current && deferred.current) {
      deferred.current = false
      setSettled(value => value + 1)
    }
  }
  const waitForScrollEnd = (list: HTMLDivElement) => {
    if ('onscrollend' in list) return
    clearTimeout(idleTimer.current)
    idleTimer.current = setTimeout(endScroll, 180)
  }

  useEffect(() => () => clearTimeout(idleTimer.current), [])

  // Stage geometry changes using the still-mounted rows. A second layout
  // pass restores the anchor before paint, once native scrolling has settled.
  useLayoutEffect(() => {
    if (!onNearEnd) return
    const list = listRef.current
    const anchor = anchorRef.current
    anchorRef.current = null
    if (list && anchor) {
      const row = Array.from(list.children).find(child => (child as HTMLElement).dataset.versionKey === anchor.key)
      if (row) {
        const delta = row.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.offset
        if (Math.abs(delta) > 0.5) list.scrollTop += delta
      }
      readScroll(list, !!shown.save)
    }
    if (shown.entries === entries && shown.save === save) return
    let keep = null
    if (list && list.scrollTop > 0.5 && (!!shown.save !== !!save ||
      shown.entries.some((row, index) => row.key !== entries[index]?.key))) {
      const nextIndices = new Map(entries.map((row, index) => [row.key, index + Number(!!save)]))
      if (save) nextIndices.set(PENDING_ROW, 0)
      keep = historyAnchor(list, nextIndices)
    }
    if (keep && (touching.current || moving.current)) {
      deferred.current = true
      return
    }
    deferred.current = false
    anchorRef.current = keep
    setShown({ entries, save })
  }, [entries, onNearEnd, readScroll, save, settled, shown])

  if (!view.save && !view.entries.length) return null
  const readNearEnd = (list: HTMLDivElement) => {
    if (list.scrollHeight - list.scrollTop <= 2 * list.clientHeight) onNearEnd?.()
  }
  const stopScrollableTouch = (event: TouchEvent<HTMLDivElement>) => {
    if (event.currentTarget.scrollHeight > event.currentTarget.clientHeight) event.stopPropagation()
  }
  const finishTouch = (event: TouchEvent<HTMLDivElement>) => {
    touching.current = event.touches.length > 0
    if (moving.current) waitForScrollEnd(event.currentTarget)
    else endScroll()
    stopScrollableTouch(event)
  }
  const pending = view.save && (
    <div key={PENDING_ROW} data-version-key={onNearEnd ? PENDING_ROW : undefined}
      className={`version-stamp-entry${view.save.red ? ' unbuilt' : ''}`} style={{ opacity: 0.85 }} title={view.save.title}>
      {view.save.text}
    </div>
  )
  const rows = view.entries.map(({ key, hash, timestamp, text, href }, i) => {
    const current = key === entries[active]?.key
    const short = hash.slice(0, 7)
    const Tag = href ? 'a' : 'div'
    return (
      <Tag key={key} href={href} aria-current={current ? 'true' : undefined} data-version-key={onNearEnd ? key : undefined}
        className={`version-stamp-entry${current ? ' active' : ''}`}
        style={{ opacity: current ? 0.7 : Math.max(0.08, 0.35 - Math.max(0, i - scroll.firstVisible) * 0.07) }}
        onClick={onPick && (() => onPick(entries.findIndex(entry => entry.key === key)))}
        title={`${short} — ${new Date(timestamp).toLocaleString()}`}>
        {text}{hovering && i === 0 && <span className="version-stamp-hash"> · {short}</span>}
      </Tag>
    )
  })
  return (
    <div className="version-stamp" onPointerDown={e => e.stopPropagation()}
      onMouseEnter={() => setHovering(true)} onMouseLeave={() => setHovering(false)}>
      {onNearEnd ? (
        <div ref={listRef} className={`version-stamp-history${view.save && scroll.atTop ? ' with-pending-at-top' : ''}`}
          role="region" aria-label="Version history" tabIndex={view.entries.length > 5 ? 0 : undefined}
          onWheel={event => {
            const list = event.currentTarget
            if (list.scrollHeight > list.clientHeight) event.stopPropagation()
            if (event.deltaY > 0) readNearEnd(list)
          }}
          onTouchStart={event => {
            touching.current = true
            readNearEnd(event.currentTarget)
            stopScrollableTouch(event)
          }}
          onTouchMove={stopScrollableTouch}
          onTouchEnd={finishTouch}
          onTouchCancel={finishTouch}
          onScrollEnd={endScroll}
          onScroll={event => {
            const list = event.currentTarget
            moving.current = true
            waitForScrollEnd(list)
            readScroll(list, !!view.save)
            readNearEnd(list)
          }}>
          {pending}
          {rows}
        </div>
      ) : <>{pending}{rows}</>}
    </div>
  )
}
