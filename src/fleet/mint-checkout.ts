import { useEffect, useState } from 'react'

export interface MintCheckout {
  user: string
  project: string
  machine: string
  revision: string
}

interface Preview extends MintCheckout {
  date: string
  existing: boolean
  others: { machine: string; sync: string }[]
}

async function request(project: string, query: string, init: RequestInit) {
  const response = await fetch(`/api/projects/${encodeURIComponent(project)}/mint-checkout${query}`, init)
  const result = await response.json()
  if (!response.ok || result.error) throw new Error(result.error || `Checkout failed (${response.status})`)
  return result
}

// A response for one selection can never enable the button for another.
export function useMintCheckout(project: string, user?: string | null, machine?: string | null) {
  const key = JSON.stringify([project, user, machine])
  const [state, setState] = useState<{ key: string; preview?: Preview; error?: string }>()
  useEffect(() => {
    if (!project || !user) { setState(undefined); return }
    const controller = new AbortController()
    const query = new URLSearchParams({ user, ...(machine ? { machine } : {}) })
    request(project, '?' + query, { signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted) setState({ key, preview: { ...result, user, project } })
      })
      .catch(error => {
        if (!controller.signal.aborted) setState({ key, error: error.message })
      })
    return () => controller.abort()
  }, [key, project, user, machine])
  return state?.key === key ? state : undefined
}

export function checkoutWarnings(others: Preview['others'], names: Map<string, string>) {
  if (!others.length) return 'Unpublished work elsewhere is unknown.'
  return others.filter(row => row.sync !== 'published').map(row => {
    const machine = names.get(row.machine) || row.machine
    if (row.sync === 'unknown') return `Unpublished work on ${machine} is unknown.`
    if (row.sync === 'not-on-work-branch') return `${machine} is on another branch. Private changes won’t be included.`
    return `Unpublished changes on ${machine} won’t be included.`
  }).join(' ')
}

export async function prepareMintCheckout({ user, project, revision, machine }: MintCheckout, operationId: string, model: string, claudeCenter?: string) {
  const result = await request(project, '', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user, revision, machine, operationId, model, claudeCenter }),
  })
  if (!result.linked || result.machine !== machine || result.revision !== revision) {
    throw new Error(`Could not verify the link for ${project} at ${revision} on ${machine}.`)
  }
}
