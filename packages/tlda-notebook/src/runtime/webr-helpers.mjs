// Minimal standalone WebR helpers extracted from deckRSession.ts so the
// standalone notebook runtime has zero dependency on the tlda SPA.

/** quarto-live's default WebR CDN base URL (`live.lua`). */
export const WEBR_CDN_BASE_URL = 'https://webr.r-wasm.org/v0.5.8/'

const mountedPackageSessions = new WeakSet()

/** Convert a captured WebR `ImageBitmap` (or test image stub) to a PNG data URL before `shelter.purge()`. */
export function imageBitmapToDataUrl(img) {
  if (typeof img === 'string' && img.startsWith('data:image/')) return img
  if (!img || typeof img !== 'object') return null
  if (typeof img.toDataURL === 'function') {
    return img.toDataURL('image/png')
  }
  const w = typeof img.width === 'number' && img.width > 0 ? img.width : 504
  const h = typeof img.height === 'number' && img.height > 0 ? img.height : 360
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.drawImage(img, 0, 0)
      return canvas.toDataURL('image/png')
    }
  }
  return null
}

async function runVoidR(session, code) {
  if (typeof session.evalRVoid === 'function') {
    await session.evalRVoid(code)
    return
  }
  const shelter = await new session.Shelter()
  try {
    await shelter.captureR(code, { withAutoprint: false, captureGraphics: false })
  } finally {
    await shelter.purge()
  }
}

export async function mountSharedPackageImage(session, scriptUrl, sharedImage, required = false) {
  if (mountedPackageSessions.has(session)) return
  if (
    !sharedImage?.dataFile ||
    !sharedImage?.metadataFile ||
    !scriptUrl ||
    !session.FS ||
    typeof fetch !== 'function' ||
    typeof DecompressionStream === 'undefined'
  ) {
    if (required) throw new Error('The notebook cannot mount its R packages in this browser.')
    return
  }
  try {
    const dataUrl = new URL(sharedImage.dataFile, scriptUrl).href
    const metaUrl = new URL(sharedImage.metadataFile, scriptUrl).href
    const [dataRes, metaRes] = await Promise.all([fetch(dataUrl), fetch(metaUrl)])
    for (const response of [dataRes, metaRes]) {
      if (!response.ok) throw new Error(`Could not load ${response.url} (HTTP ${response.status}).`)
    }
    const [compressed, metadata] = await Promise.all([
      dataRes.arrayBuffer(),
      metaRes.json(),
    ])
    const bytes = metadata.gzip
      ? await new Response(
          new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')),
        ).arrayBuffer()
      : compressed
    try {
      await session.FS.mkdir('/qimg')
    } catch {
      // `/qimg` already exists
    }
    await session.FS.mount(
      'WORKERFS',
      { packages: [{ blob: new Uint8Array(bytes), metadata }] },
      '/qimg',
    )
    // Last, since it can't be written to: whatever else is installed goes into the first.
    await runVoidR(session, '.libPaths(c(.libPaths(), "/qimg"))')
    mountedPackageSessions.add(session)
  } catch (error) {
    if (required) throw error
    // Best-effort shared image mount
  }
}
