import { STORE_HTTP } from '../activeConfig'
import { onlyInput, texInputs } from './source-editor-paper-outline'

const api = (project: string, path: string) => `${STORE_HTTP.replace(/\/$/, '')}/api/projects/${encodeURIComponent(project)}${path}`

/** The paths in the project's accepted source. */
export async function acceptedSourcePaths(project: string): Promise<string[]> {
  try {
    const res = await fetch(api(project, '/source-files'))
    const { files } = res.ok ? await res.json() : { files: null }
    return Array.isArray(files) ? files.map(file => String(file).replace(/^\.\//, '')) : []
  } catch {
    return []
  }
}

export async function readSource(project: string, file: string) {
  const response = await fetch(api(project, '/source/' + encodeURIComponent(file)))
  if (!response.ok) throw new Error(`source ${response.status}`)
  return response.text()
}

/** The project's file that an `\input` in `from` names. */
export function inputFile(files: string[], from: string, path: string) {
  const name = (/\.\w+$/.test(path) ? path : path + '.tex').replace(/^\.\//, '')
  const folder = from.split('/').slice(0, -1)
  // TeX looks from the main file's folder, which one of these is.
  return [...Array(folder.length + 1).keys()].map(deep => [...folder.slice(0, deep), name].join('/')).find(file => files.includes(file)) ?? null
}

/**
 * The file whose outline to open for `file`: the one with a row for what the
 * person is reading, when that is known. A file that only brings in one other
 * has nothing to outline, so it is that other one's.
 */
export async function outlineFile(project: string, file: string, reading?: { file: string } | null): Promise<string> {
  if (!/\.tex$/i.test(file)) return file
  const files = await acceptedSourcePaths(project)
  const seen = new Set<string>()
  async function home(at: string): Promise<string | null> {
    if (seen.has(at)) return null
    seen.add(at)
    if (at === reading?.file) return at
    const inputs = texInputs(await readSource(project, at)).flatMap(({ path }) => inputFile(files, at, path) ?? [])
    if (inputs.includes(reading!.file)) return at
    for (const input of inputs) {
      const found = await home(input)
      if (found) return found
    }
    return null
  }
  let at = file
  if (reading && file !== reading.file) at = await home(file) || file
  else if (reading) {
    // The page is that file's own. Its row is in whichever file brings it in.
    const brings = await Promise.all(files.filter(other => other !== file && /\.tex$/i.test(other)).map(async other =>
      texInputs(await readSource(project, other).catch(() => '')).some(({ path }) => inputFile(files, other, path) === file) ? other : null))
    at = brings.find(Boolean) || file
  }
  for (let hops = 0; hops < 5; hops++) {
    const only = onlyInput(await readSource(project, at))
    const next = only && inputFile(files, at, only)
    if (!next) break
    at = next
  }
  return at
}
