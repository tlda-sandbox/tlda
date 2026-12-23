// Direct Gemini variants from `agy models`. The suffix selects the effort.
export const DEFAULT_AGY_CLOUD_MODEL = 'gemini-4-neon-low'
export const AGY_CLOUD_MODELS = Object.freeze([
  DEFAULT_AGY_CLOUD_MODEL, 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh',
  'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
  'gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh',
  'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh',
])

// Keep dots in the configured handle and on the wire. Only Gmail identity
// comparisons ignore them.
export const isAgyAccount = value => typeof value === 'string' && /^[a-z0-9]+(?:\.[a-z0-9]+)*$/.test(value)
