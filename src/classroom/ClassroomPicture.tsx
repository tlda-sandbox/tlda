import { useEffect, useRef, useState } from 'react'
import { classroomProfiles, type Classmate } from './api'
import { centeredCrop, fitCrop, type Crop, type Point } from './cropPicture'

export function Portrait({ course, person }: { course: string; person: Classmate }) {
  const { profileId, picture } = person
  const [source, setSource] = useState<{ key: string; url: string }>()
  useEffect(() => {
    if (!picture) return
    const controller = new AbortController()
    let url: string
    void classroomProfiles(course).picture(profileId, controller.signal).then(blob => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setSource({ key: picture, url })
    }).catch(() => { if (!controller.signal.aborted) setSource(undefined) })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [course, profileId, picture])
  return picture && source?.key === picture ? <img alt="" src={source.url} /> : null
}

function gesture(points: Map<number, Point>) {
  const [a, b = a] = [...points.values()]
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) }
}

function PictureCrop({ crop, change }: { crop: Crop; change: (crop: Crop) => void }) {
  const pointers = useRef(new Map<number, Point>())
  const dragging = useRef(crop)
  const { image, x, y, side } = crop
  const { naturalWidth: w, naturalHeight: h } = image
  const shortest = Math.min(w, h)
  const zoom = shortest / side
  const canZoom = shortest > 384
  const canMove = canZoom || w !== h
  function point(event: React.PointerEvent) {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height }
  }
  return <div className="classroom-picture-fit">
    <div className="classroom-picture-crop" tabIndex={canMove ? 0 : undefined}
      onKeyDown={event => {
        if (!canMove || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
        event.preventDefault()
        const dx = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
        const dy = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
        change(fitCrop(crop, 1, { x: dx * 0.05, y: dy * 0.05 }, { x: 0, y: 0 }))
      }}
      onPointerDown={event => {
        if (!canMove || pointers.current.size >= 2) return
        if (!pointers.current.size) dragging.current = crop
        event.currentTarget.setPointerCapture(event.pointerId)
        pointers.current.set(event.pointerId, point(event))
      }}
      onPointerUp={event => { pointers.current.delete(event.pointerId) }}
      onPointerCancel={event => { pointers.current.delete(event.pointerId) }}
      onLostPointerCapture={event => { pointers.current.delete(event.pointerId) }}
      onPointerMove={event => {
        const points = pointers.current
        if (!points.has(event.pointerId)) return
        const from = gesture(points)
        points.set(event.pointerId, point(event))
        const to = gesture(points)
        // Both fingers can move before React paints the next frame.
        dragging.current = fitCrop(dragging.current, from.distance ? to.distance / from.distance : 1, from, to)
        change(dragging.current)
      }}>
      <img src={image.src} alt="Your picture" draggable={false} style={{
        width: `${100 * w / side}%`, height: `${100 * h / side}%`,
        left: `${-100 * x / side}%`, top: `${-100 * y / side}%`,
      }} />
    </div>
    {canMove && <div>Drag{canZoom && <span className="classroom-picture-pinch"> and pinch</span>} to fit your face.</div>}
    {canZoom && <label>Zoom<input type="range" min={1} max={shortest / 384} step="0.01" value={zoom}
      onChange={event => change(fitCrop(crop, event.target.valueAsNumber / zoom))} /></label>}
  </div>
}

export function ProfileFields({ course, names, pronouns, setPronouns, current, crop, onChange }: {
  course: string
  names?: string[]
  pronouns: string
  setPronouns: (value: string) => void
  current?: Classmate
  crop?: Crop | null
  onChange: (value: Crop | null) => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const selection = useRef(0)
  const [error, setError] = useState('')
  const selected = crop?.image
  const existing = crop === undefined && current?.picture
  const people = names ? new Intl.ListFormat('en').format(names) : 'your instructors'
  const who = names?.length === 1 ? names[0].split(/\s+/)[0] : 'your instructors'
  useEffect(() => () => { if (selected) URL.revokeObjectURL(selected.src) }, [selected])
  useEffect(() => () => { selection.current++ }, [])

  async function choose(file: File) {
    const next = ++selection.current
    setError('')
    if (file.size > 16 * 1024 * 1024) return setError('Choose a picture under 16 MB.')
    if (!/^image\/(jpeg|png|webp|heic|heif|avif)$/i.test(file.type)) return setError('Choose a camera picture, JPEG, PNG, WebP or AVIF.')
    const image = new Image()
    image.src = URL.createObjectURL(file)
    try {
      await image.decode()
      if (image.naturalWidth * image.naturalHeight > 50_000_000) throw new Error()
      if (selection.current === next) {
        onChange(centeredCrop(image))
        return
      }
    } catch {
      if (selection.current === next) setError('This picture could not be opened. Try a smaller JPEG or PNG.')
    }
    URL.revokeObjectURL(image.src)
  }
  return <div className="classroom-profile-fields">
    <div><strong>Optional</strong>
      <div>{people ? `Only ${people} can see your picture and pronouns.` : 'No instructors can see your picture or pronouns right now.'}</div>
      {!current && <div>You can change these in your account.</div>}
    </div>
    <label>Pronouns<input value={pronouns} onChange={event => setPronouns(event.target.value)} /></label>
    <div>
      <div>Picture</div>
      <div>One that looks like you, so {who} can learn your name.</div>
      <div className="classroom-picture-choice">
        <input hidden type="file" ref={picker} accept="image/*" aria-label="Picture" onChange={event => {
          const file = event.currentTarget.files?.[0]
          if (file) void choose(file)
          event.currentTarget.value = ''
        }} />
        {existing && <Portrait course={course} person={current} />}
        {crop && <PictureCrop crop={crop} change={onChange} />}
        <button type="button" disabled={!names} onClick={() => picker.current?.click()}>{crop || existing ? 'Change' : 'Add picture'}</button>
        {(crop || existing) && <button type="button" onClick={() => {
          selection.current++
          onChange(null)
          setError('')
        }}>Remove</button>}
      </div>
      {error && <div role="alert" className="classroomError">{error}</div>}
    </div>
  </div>
}
