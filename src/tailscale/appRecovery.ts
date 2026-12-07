import { useSyncExternalStore } from 'react'
import { ACTIVE_CONFIG } from '../activeConfig'
import {
  createConnectionRecoveryController,
  getActiveConnectionRecovery,
  setActiveConnectionRecovery,
  type ConnectionRecoveryController,
  type ConnectionRecoverySnapshot,
} from './connectionRecovery'

let initialized = false

export function initAppConnectionRecovery(): ConnectionRecoveryController {
  const existing = getActiveConnectionRecovery()
  if (initialized && existing) return existing
  initialized = true
  const controller = createConnectionRecoveryController({
    config: {
      ...ACTIVE_CONFIG,
      pageOrigin: typeof window !== 'undefined' ? window.location.origin : null,
    },
  })
  setActiveConnectionRecovery(controller, true)
  return controller
}

export function getAppConnectionRecovery(): ConnectionRecoveryController {
  return initAppConnectionRecovery()
}

export function useConnectionRecovery(): ConnectionRecoverySnapshot {
  const controller = getAppConnectionRecovery()
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
}
