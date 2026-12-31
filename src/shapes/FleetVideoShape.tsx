import { useSyncExternalStore, type ReactNode } from 'react'
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  useEditor,
  type TLPropsMigrations,
} from 'tldraw'
import { getLiveVideoTiles, subscribeLiveVideoTiles, type LiveVideoTile } from '../livekit/liveVideoRegistry'
import { getCallMics, subscribeCallMics } from '../livekit/callMics'
import { MutedMark } from '../livekit/CallIcons'
import { isMyFleetShape, nudgeFleetPanelResize, nudgeFleetPanelTranslate } from './fleet-utils'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { FleetHudRenderGate } from './useIsInViewport'
import './fleet-video.css'

export class FleetVideoShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-video' as const
  static override props = {
    w: T.number,
    h: T.number,
    tileKeys: T.string,
    userId: T.optional(T.string),
    deviceId: T.optional(T.string),
  }
  static override migrations: TLPropsMigrations = {
    sequence: [
      {
        id: 'com.tldraw.shape.fleet-video/1',
        up: (props: any) => {
          const { title: _title, ...rest } = props
          return rest
        },
        down: 'none' as const,
      },
    ],
  }

  getDefaultProps() {
    return { w: 260, h: 172, tileKeys: '[]', userId: undefined, deviceId: undefined }
  }

  override canEdit = () => false
  override onTranslate = (initial: any, current: any) => nudgeFleetPanelTranslate(this.editor, initial, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: any) {
    return (
      <FleetHudRenderGate>
        <HTMLContainer style={{ pointerEvents: 'all' }}>
          <FleetVideoComponent shape={shape} />
        </HTMLContainer>
      </FleetHudRenderGate>
    )
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} />
  }
}

function parseTileKeys(value: string): string[] {
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function FleetVideoComponent({ shape }: { shape: any }) {
  const editor = useEditor()
  const allTiles = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles, getLiveVideoTiles)
  const isOwnPanel = isMyFleetShape(shape)

  const keys = parseTileKeys(shape.props.tileKeys)
  const keySet = new Set(keys)
  const tiles = isOwnPanel ? allTiles : allTiles.filter((tile): tile is LiveVideoTile => {
    if (!keySet.has(tile.key)) return false
    return !tile.local
  })
  if (!isOwnPanel && tiles.length === 0) return null

  const { w, h } = shape.props

  return (
    <div
      className="fleet-shape fleet-video-shape"
      style={{ width: w, height: h }}
    >
      <FleetPanelButtonGroup editor={editor} shape={shape} />
      <LiveVideoTiles tiles={tiles} />
    </div>
  )
}

/** `own` stands in for the name on your own picture. */
export function LiveVideoTiles({ tiles, own }: { tiles: LiveVideoTile[], own?: ReactNode }) {
  const mics = useSyncExternalStore(subscribeCallMics, getCallMics)
  return (
    <div className="fleet-video-shape__grid">
      {tiles.length === 0 ? (
        <div className="fleet-video-shape__empty">waiting for video</div>
      ) : tiles.slice(0, 4).map(tile => (
        <div key={tile.key} className={`fleet-video-shape__tile${mics.get(tile.identity)?.speaking ? ' fleet-video-shape__tile--speaking' : ''}`}>
          <LiveVideoElement tile={tile} />
          {(tile.local && own) || (
            <div className="fleet-video-shape__label">{tile.name || tile.identity}{mics.get(tile.identity)?.muted && <MutedMark />}</div>
          )}
        </div>
      ))}
    </div>
  )
}

// You see yourself as in a mirror; what is sent isn't turned. A camera that faces
// away from you isn't a mirror either.
function isMirror(tile: LiveVideoTile) {
  return !!tile.local && tile.stream.getVideoTracks()[0]?.getSettings().facingMode !== 'environment'
}

function LiveVideoElement({ tile }: { tile: LiveVideoTile }) {
  return (
    <video
      className={`fleet-video-shape__media${isMirror(tile) ? ' fleet-video-shape__media--mirror' : ''}`}
      autoPlay
      muted
      playsInline
      ref={(el) => {
        if (!el) return
        if (el.srcObject !== tile.stream) el.srcObject = tile.stream
        void el.play().catch(() => {})
      }}
    />
  )
}
