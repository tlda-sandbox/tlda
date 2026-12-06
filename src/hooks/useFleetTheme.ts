/**
 * useFleetTheme — restores theme on mount before DarkModeToggle renders (no flash).
 *
 * Two orthogonal axes:
 *   family  — 'fog' | 'warm' | 'power' | null (default tldraw)
 *   scheme  — 'dark' | 'light' | 'system'
 *
 * Body class is derived from family + resolved dark/light at runtime.
 * When scheme='system', re-applies on prefers-color-scheme change.
 */

import { useEffect, useState } from 'react'

export const THEME_FAMILIES = [
  { value: null, label: 'One', icon: '○' },
  { value: 'fog', label: 'Fog', icon: '🌊' },
  { value: 'warm', label: 'Warm', icon: '☀︎' },
  { value: 'power', label: 'Power Company', icon: '◆' },
] as const

export type ThemeFamily = (typeof THEME_FAMILIES)[number]['value']
export type ColorScheme = 'dark' | 'light' | 'system'

export const SCHEME_OPTIONS: ReadonlyArray<{ value: ColorScheme; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

export const THEME_FAMILY_OPTIONS: ReadonlyArray<{ value: string; family: ThemeFamily; label: string }> =
  THEME_FAMILIES.map(({ value, label }) => ({ value: value ?? '', family: value, label }))

export const FAMILY_KEY = 'tlda-theme-family'
export const SCHEME_KEY = 'tlda-color-scheme'

const FAMILY_CLASSES = THEME_FAMILIES.flatMap(({ value }) =>
  value ? [value + '-light-mode', value + '-dark-mode'] : [])

const _themeListeners = new Set<() => void>()

export function subscribeFleetTheme(cb: () => void): () => void {
  _themeListeners.add(cb)
  return () => { _themeListeners.delete(cb) }
}

function notifyFleetTheme() {
  _themeListeners.forEach(cb => cb())
}

function migrate() {
  if (localStorage.getItem(FAMILY_KEY) !== null) return
  const old = localStorage.getItem('tlda-theme')
  if (old === 'fog-dark') {
    localStorage.setItem(FAMILY_KEY, 'fog');  localStorage.setItem(SCHEME_KEY, 'dark')
  } else if (old === 'fog-light') {
    localStorage.setItem(FAMILY_KEY, 'fog');  localStorage.setItem(SCHEME_KEY, 'light')
  } else if (old === 'warm' || localStorage.getItem('tlda-warm-mode') === 'true') {
    localStorage.setItem(FAMILY_KEY, 'warm'); localStorage.setItem(SCHEME_KEY, 'light')
  } else {
    localStorage.setItem(FAMILY_KEY, '');     localStorage.setItem(SCHEME_KEY, 'system')
  }
}

export function getStoredFamily(): ThemeFamily {
  migrate()
  const v = localStorage.getItem(FAMILY_KEY)
  const family = THEME_FAMILIES.find(option => option.value === v)
  if (family) return family.value
  if (v) localStorage.setItem(FAMILY_KEY, '')
  return null
}

export function setStoredFamily(f: ThemeFamily) {
  localStorage.setItem(FAMILY_KEY, f ?? '')
  notifyFleetTheme()
}

export function getStoredScheme(): ColorScheme {
  migrate()
  const v = localStorage.getItem(SCHEME_KEY)
  if (v === 'dark' || v === 'light' || v === 'system') return v
  return 'system'
}

export function setStoredScheme(s: ColorScheme) {
  localStorage.setItem(SCHEME_KEY, s)
  notifyFleetTheme()
}

export function resolveIsDark(scheme: ColorScheme): boolean {
  if (scheme === 'dark') return true
  if (scheme === 'light') return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function applyThemeClass(family: ThemeFamily, scheme: ColorScheme) {
  const isDark = resolveIsDark(scheme)
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light')
  document.body.classList.remove(...FAMILY_CLASSES)
  if (family) document.body.classList.add(family + (isDark ? '-dark-mode' : '-light-mode'))
}

export function useFleetTheme() {
  const [isDark, setIsDark] = useState(() => resolveIsDark(getStoredScheme()))

  useEffect(() => {
    const applyStoredTheme = () => {
      const scheme = getStoredScheme()
      applyThemeClass(getStoredFamily(), scheme)
      setIsDark(resolveIsDark(scheme))
    }
    applyStoredTheme()

    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', applyStoredTheme)
    const unsub = subscribeFleetTheme(applyStoredTheme)
    return () => {
      mq.removeEventListener('change', applyStoredTheme)
      unsub()
    }
  }, [])

  return isDark
}
