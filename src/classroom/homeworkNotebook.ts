import * as tldraw from 'tldraw'
import { LICENSE_KEY } from '../activeConfig'

/** Whether this address is a student's homework, which the class server opens this reader at. */
export function isHomeworkNotebook(url: URL): boolean {
  return /^\/classroom\/assignments\/[^/]+\/draft\/?$/.test(url.pathname)
}

type License = { state: { get(): string } }

/** tldraw's own answer, for this key at this address, to whether it will keep the canvas. */
export async function canvasIsLicensed(key: string = LICENSE_KEY): Promise<boolean> {
  const { LicenseManager } = tldraw as unknown as { LicenseManager: new (key: string) => License }
  const license = new LicenseManager(key)
  for (let waited = 0; license.state.get() === 'pending' && waited < 3000; waited += 20) await new Promise(resolve => setTimeout(resolve, 20))
  return !['pending', 'expired', 'unlicensed-production'].includes(license.state.get())
}
