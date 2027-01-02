import { useCallback, useEffect, useState } from 'react'
import { DATABASE_HTTP } from '../activeConfig'
import type { MintPlaces } from './useModelMachines'

// The connected daemon keys a mint may name (`air:testing`), as the server
// reports them on /api/health: the same list `delegate(help)` prints as
// Machines, with the places outside them last (cloud, agy, google) while they can start
// an agent, and the models of those. Re-read on `refresh`, since daemons come and go.
export function useConnectedDaemons(): { machines: string[]; places: MintPlaces; refresh: () => void } {
  const [{ machines, places }, setChoices] = useState<{ machines: string[]; places: MintPlaces }>({ machines: [], places: {} })
  const refresh = useCallback(() => {
    fetch(`${DATABASE_HTTP}/api/health`)
      .then(r => r.json())
      .then(data => setChoices({ places: data?.places || {}, machines: [...(Array.isArray(data?.machines) ? data.machines.map(String) : []), ...Object.keys(data?.places || {})] }))
      .catch(() => setChoices({ machines: [], places: {} }))
  }, [])
  useEffect(() => { refresh() }, [refresh])
  return { machines, places, refresh }
}
