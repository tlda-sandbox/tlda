import { useEffect, useState } from 'react'
import { fetchDocConfig, type DocConfig } from '../pageSource'
import { onBuildProgressSignal, onBuildQueueSignal } from '../useYjsSync'

/**
 * The project record the version wheel and the build pill both read, re-read
 * every five seconds and whenever a build reports progress or a result. One
 * reader per project however many components read it, so the pill knows a
 * build is running without waiting for a compiler line: a LaTeX build sends
 * none to the document's room.
 */
const POLL_MS = 5000

type Listener = (value: DocConfig | null, problem?: string) => void
type Reader = { value: DocConfig | null; listeners: Set<Listener>; stop: () => void }
const readers = new Map<string, Reader>()

function subscribe(projectName: string, listener: Listener) {
  let reader = readers.get(projectName)
  if (!reader) {
    let stopped = false
    const created: Reader = { value: null, listeners: new Set(), stop: () => {} }
    const read = () => {
      fetchDocConfig(projectName)
        .then(config => {
          if (stopped) return
          if (!config) throw new Error(`Project ${projectName} is unavailable.`)
          created.value = config
          for (const each of created.listeners) each(config)
        })
        // A failed read leaves the last reading rather than blanking it: no
        // reading is not "current".
        .catch(error => {
          if (!stopped) for (const each of created.listeners) each(null, error.message)
        })
    }
    const offProgress = onBuildProgressSignal(read)
    const offQueue = onBuildQueueSignal(read)
    const timer = setInterval(read, POLL_MS)
    created.stop = () => { stopped = true; offProgress(); offQueue(); clearInterval(timer) }
    readers.set(projectName, created)
    reader = created
    read()
  } else if (reader.value) {
    listener(reader.value)
  }
  reader.listeners.add(listener)
  const held = reader
  return () => {
    held.listeners.delete(listener)
    if (held.listeners.size === 0) {
      held.stop()
      if (readers.get(projectName) === held) readers.delete(projectName)
    }
  }
}

export function useProjectRecord(projectName: string, onProblem?: (problem: string | null) => void): DocConfig | null {
  const [record, setRecord] = useState<DocConfig | null>(() => readers.get(projectName)?.value ?? null)
  useEffect(() => {
    setRecord(readers.get(projectName)?.value ?? null)
    return subscribe(projectName, (value, problem) => {
      if (value) setRecord(value)
      onProblem?.(problem ?? null)
    })
  }, [projectName, onProblem])
  return record
}
