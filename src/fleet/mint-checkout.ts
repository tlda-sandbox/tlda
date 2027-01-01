import { useEffect, useState } from 'react'
import { requestMintCheckout } from './fleet-data.mjs'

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

// A response for one selection can never enable the button for another.
export function useMintCheckout(project: string, user?: string | null, machine?: string | null, generation = 0) {
  const key = JSON.stringify([project, user, machine, generation])
  const [state, setState] = useState<{ key: string; preview?: Preview; error?: string }>()
  useEffect(() => {
    if (!project || !user) { setState(undefined); return }
    let cancelled = false
    requestMintCheckout(user, { project, machine })
      .then(result => {
        if (!cancelled) setState({ key, preview: { ...result, user, project } })
      })
      .catch(error => {
        if (!cancelled) setState({ key, error: error.message })
      })
    return () => { cancelled = true }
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
  const result = await requestMintCheckout(user, { project, machine, revision, operationId, model, claudeCenter, apply: true })
  if (!result.linked || !result.bindingId || result.machine !== machine || result.revision !== revision) {
    throw new Error(`Could not verify the link for ${project} at ${revision} on ${machine}.`)
  }
  return result.bindingId as string
}
