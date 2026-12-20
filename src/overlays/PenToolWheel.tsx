import { useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { useEditor, useValue } from 'tldraw'
import { ChevronGlyph, SlideJumpGlyph } from '../DeckNavControls'
import { CrossDot } from '../shapes/HighlighterSliderShape'
import { penToolWheel, penToolWheelView, swatchPoint, wheelIcon, WHEEL_COLORS, WHEEL_TARGETS, type WheelView } from '../tools/penToolWheel'

const SWATCH_PX = 14
const PICKED_SWATCH_PX = penToolWheel.swatchRadiusPx * 2
const TOOL_DISC_PX = 22
const ICON_PX = 18

type Point = { x: number; y: number }

/** An icon drawn through a mask in the current text color. */
function MaskIcon({ url, size, opacity }: { url: string; size: number; opacity: number }) {
  const mask = `url("${url}")`
  return <span style={{
    display: 'block', width: size, height: size, opacity, transition: 'opacity 0.08s',
    backgroundColor: 'currentColor',
    WebkitMaskImage: mask, maskImage: mask,
    WebkitMaskSize: '100%', maskSize: '100%',
    WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
    WebkitMaskPosition: 'center', maskPosition: 'center',
  }} />
}

/** Something centered on a point of the circle. */
function At({ size, p, children, style }: { size: number; p: Point; children: ReactNode; style?: CSSProperties }) {
  return <div style={{
    position: 'absolute', left: size / 2 + p.x, top: size / 2 + p.y, transform: 'translate(-50%, -50%)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', ...style,
  }}>{children}</div>
}

/** One fixed band. The center previews the choice under the pen. */
export function PenToolWheel() {
  const editor = useEditor()
  const view = useSyncExternalStore(penToolWheelView.subscribe, penToolWheelView.get)
  const colorId = useValue('pen-wheel-color', () =>
    (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'yellow', [editor])
  if (!view) return null
  return <Wheel view={view} colorId={colorId} />
}

function Wheel({ view, colorId }: { view: WheelView; colorId: string }) {
  const { phase, x, y, radius, current, hover } = view
  const { bandOpacity, iconRestOpacity, iconActiveOpacity, closeFadeMs } = penToolWheel
  const size = 2 * (radius + 16)
  const tone = (active: boolean) => active ? iconActiveOpacity : iconRestOpacity
  const toolPoints = WHEEL_TARGETS.map(t => ({ x: t.dx * radius, y: t.dy * radius }))
  const rotation = view.colorRotation ?? 0
  const hard = !!view.step?.startsWith('slide')
  const picked = view.colorHover ?? view.color ?? colorId
  const choice = (tool: NonNullable<WheelView['hover']>, preview = false) => {
    const opacity = preview ? 1 : tone(tool === (hover ?? current))
    if (tool === 'prev' || tool === 'next') {
      const Glyph = hard && hover === tool ? SlideJumpGlyph : ChevronGlyph
      return <span style={{ display: 'flex', opacity }}><Glyph previous={tool === 'prev'} size={ICON_PX} /></span>
    }
    const icon = wheelIcon(tool, preview ? picked : colorId)
    return icon.fill
      ? <CrossDot size={preview ? 30 : TOOL_DISC_PX} opacity={opacity} fill={icon.fill} ring={null} maskUrl={icon.maskUrl} iconColor="white" blend="overlay" />
      : <MaskIcon url={icon.maskUrl} size={preview ? 24 : ICON_PX} opacity={opacity} />
  }
  const selected = { outline: '2px solid currentColor', outlineOffset: 2, borderRadius: '50%' }
  return (
    <div aria-hidden="true" data-pen-tool-wheel={phase} data-wheel-hover={hover ?? ''} style={{
      position: 'fixed', left: x - size / 2, top: y - size / 2, width: size, height: size,
      pointerEvents: 'none', zIndex: 9999, color: 'var(--tl-color-text)',
      opacity: phase === 'closing' ? 0 : 1, transition: `opacity ${closeFadeMs}ms ease`,
    }}>
      <svg width={size} height={size} style={{ position: 'absolute', inset: 0 }}>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="currentColor" strokeOpacity={bandOpacity} strokeWidth="3" />
      </svg>
      {view.colorTool ? WHEEL_COLORS.map((slot, i) => {
        const active = slot.id === picked
        const width = active ? PICKED_SWATCH_PX : SWATCH_PX
        return <At key={slot.id} size={size} p={swatchPoint(i, rotation, radius)} style={active ? selected : undefined}>
          <div style={{ width, height: width, borderRadius: '50%', background: slot.color, opacity: active ? 1 : iconActiveOpacity }} />
        </At>
      }) : WHEEL_TARGETS.map(({ tool }, i) => {
        if ((tool === 'prev' || tool === 'next') && !view.navigation) return null
        return <At key={tool} size={size} p={toolPoints[i]} style={tool === hover ? selected : undefined}>
          {choice(tool)}
        </At>
      })}
      {hover && <At size={size} p={{ x: 0, y: 0 }}>{choice(hover, true)}</At>}
    </div>
  )
}
