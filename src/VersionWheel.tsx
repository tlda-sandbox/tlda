import { useState } from 'react'
import './VersionWheel.css'

type Entry = { key: string; hash: string; timestamp: number; text: string; href?: string }

export function VersionWheel({ entries, active, onPick, save }: {
  entries: Entry[]
  active: number
  onPick?: (index: number) => void
  save?: { text: string; title: string; red: boolean } | null
}) {
  const [hovering, setHovering] = useState(false)
  if (!save && !entries.length) return null
  return (
    <div className="version-stamp" onPointerDown={e => e.stopPropagation()}
      onMouseEnter={() => setHovering(true)} onMouseLeave={() => setHovering(false)}>
      {save && (
        <div className={`version-stamp-entry${save.red ? ' unbuilt' : ''}`} style={{ opacity: 0.85 }} title={save.title}>
          {save.text}
        </div>
      )}
      {entries.map(({ key, hash, timestamp, text, href }, i) => {
        const current = i === active
        const short = hash.slice(0, 7)
        const Tag = href ? 'a' : 'div'
        return (
          <Tag key={key} href={href} aria-current={current ? 'true' : undefined}
            className={`version-stamp-entry${current ? ' active' : ''}`}
            style={{ opacity: current ? 0.7 : Math.max(0.08, 0.35 - i * 0.07) }}
            onClick={onPick && (() => onPick(i))}
            title={`${short} — ${new Date(timestamp).toLocaleString()}`}>
            {text}{hovering && i === 0 && <span className="version-stamp-hash"> · {short}</span>}
          </Tag>
        )
      })}
    </div>
  )
}
