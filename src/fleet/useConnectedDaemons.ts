import { useCallback, useEffect, useRef, useState } from 'react'
import { DATABASE_HTTP } from '../activeConfig'
import { CLOUD_MACHINE } from './mint-input'

// The connected daemon keys a mint may name (`air:testing`), as the server
// reports them on /api/health: the same list `delegate(help)` prints as
// Machines, with "cloud" last when it can start an agent. Re-read on `refresh`,
// since daemons come and go.
export function useConnectedDaemons(): { machines: string[]; refresh: () => void } {
  const [machines, setMachines] = useState<string[]>([])
  const latest = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++latest.current
    try {
      const data = await fetch(`${DATABASE_HTTP}/api/health`).then(r => r.json())
      if (request === latest.current) {
        setMachines([...(Array.isArray(data?.machines) ? data.machines.map(String) : []), ...(data?.cloud ? [CLOUD_MACHINE] : [])])
      }
    } catch {
      if (request === latest.current) setMachines([])
    }
  }, [])
  useEffect(() => { refresh() }, [refresh])
  return { machines, refresh }
}
