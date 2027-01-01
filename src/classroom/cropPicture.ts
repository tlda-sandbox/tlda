// Both the preview and the upload use the same upright source pixels.
export type Crop = { image: HTMLImageElement; x: number; y: number; side: number }

export function centeredCrop(image: HTMLImageElement): Crop {
  const { naturalWidth: w, naturalHeight: h } = image
  const side = Math.min(w, h)
  return { image, x: (w - side) / 2, y: (h - side) / 2, side }
}

export type Point = { x: number; y: number }
const center = { x: 0.5, y: 0.5 }

// Keep the point under the fingers fixed as the distance changes. A crop
// can never run off the image or magnify past the saved resolution.
export function fitCrop(crop: Crop, ratio: number, from = center, to = center): Crop {
  const { image } = crop
  const { naturalWidth: w, naturalHeight: h } = image
  const side = Math.min(w, h, Math.max(384, crop.side / ratio))
  const x = Math.min(w - side, Math.max(0, crop.x + from.x * crop.side - to.x * side))
  const y = Math.min(h - side, Math.max(0, crop.y + from.y * crop.side - to.y * side))
  return { image, x, y, side }
}

// Only the selected square leaves the phone. Keep it below the browser's
// keepalive budget so Continue can navigate during the background upload.
export async function cropPicture({ image, x, y, side }: Crop) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 384
  const context = canvas.getContext('2d')!
  context.fillStyle = 'white'
  context.fillRect(0, 0, 384, 384)
  context.drawImage(image, x, y, side, side, 0, 0, 384, 384)
  for (const quality of [0.92, 0.82, 0.68, 0.5]) {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (blob && blob.size < 64000) return blob
  }
  throw new Error('Could not prepare this picture.')
}
