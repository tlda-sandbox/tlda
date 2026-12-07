import { useRef, useState, useEffect, useCallback, useMemo } from 'react'
import { CW, CH, toCanvas, fromCanvas, drawCurve } from '../curveEditor'
import type { CurveEditorOptions, CurveHandles } from '../curveEditor'

export interface CurveEditorProps {
  value: CurveHandles
  onChange: (h: CurveHandles) => void
  yMin?: number
  yMax?: number
  clampY?: boolean
  xLabels?: [string, string]
  yLabels?: [string, string]
  ariaLabel?: string
}

export function CurveEditor({
  value,
  onChange,
  yMin,
  yMax,
  clampY,
  xLabels,
  yLabels,
  ariaLabel = 'Response curve editor',
}: CurveEditorProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [h1, setH1] = useState(value.h1)
  const [h2, setH2] = useState(value.h2)
  const dragRef = useRef<{ handle: 'h1' | 'h2'; pointerId: number } | null>(null)
  const h1Ref = useRef(h1); h1Ref.current = h1
  const h2Ref = useRef(h2); h2Ref.current = h2

  // Sync external updates (e.g. Reset default or remote pref sync) when idle.
  useEffect(() => {
    if (dragRef.current) return
    setH1(prev => (prev.x === value.h1.x && prev.y === value.h1.y ? prev : value.h1))
    setH2(prev => (prev.x === value.h2.x && prev.y === value.h2.y ? prev : value.h2))
  }, [value, value.h1.x, value.h1.y, value.h2.x, value.h2.y])

  const opts = useMemo<CurveEditorOptions>(() => ({
    yMin,
    yMax,
    clampY,
    xLabels,
    yLabels,
  }), [yMin, yMax, clampY, xLabels?.[0], xLabels?.[1], yLabels?.[0], yLabels?.[1]])

  useEffect(() => {
    const ctx = canvasRef.current?.getContext('2d')
    if (ctx) drawCurve(ctx, h1, h2, opts)
  }, [h1, h2, opts])

  const canvasCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const el = e.currentTarget
    const rect = el.getBoundingClientRect()
    const w = rect.width || CW
    const h = rect.height || CH
    return [
      (e.clientX - rect.left) * (CW / w),
      (e.clientY - rect.top) * (CH / h),
    ] as const
  }

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const [mx, my] = canvasCoords(e)
    const [h1x, h1y] = toCanvas(h1Ref.current.x, h1Ref.current.y, opts)
    const [h2x, h2y] = toCanvas(h2Ref.current.x, h2Ref.current.y, opts)
    const d1 = Math.hypot(mx - h1x, my - h1y)
    const d2 = Math.hypot(mx - h2x, my - h2y)
    const hitRadius = e.pointerType === 'touch' || e.pointerType === 'pen' ? 24 : 14
    const picked = d1 <= d2 && d1 < hitRadius ? 'h1' : d2 < hitRadius ? 'h2' : null
    if (!picked) return
    e.stopPropagation()
    e.preventDefault()
    dragRef.current = { handle: picked, pointerId: e.pointerId }
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* synthetic/jsdom pointer */ }
  }, [opts])

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    e.stopPropagation()
    e.preventDefault()
    const [mx, my] = canvasCoords(e)
    const [ax, ay] = fromCanvas(mx, my, opts)
    if (drag.handle === 'h1') {
      const newH1 = { x: ax, y: ay }
      setH1(newH1)
      onChange({ h1: newH1, h2: h2Ref.current })
    } else {
      const newH2 = { x: ax, y: ay }
      setH2(newH2)
      onChange({ h1: h1Ref.current, h2: newH2 })
    }
  }, [onChange, opts])

  const endDrag = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* synthetic/jsdom pointer */ }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      width={CW}
      height={CH}
      role="application"
      aria-label={ariaLabel}
      data-curve-h1={`${h1.x.toFixed(3)},${h1.y.toFixed(3)}`}
      data-curve-h2={`${h2.x.toFixed(3)},${h2.y.toFixed(3)}`}
      style={{ display: 'block', borderRadius: 4, cursor: 'crosshair', width: '100%', touchAction: 'none' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    />
  )
}
