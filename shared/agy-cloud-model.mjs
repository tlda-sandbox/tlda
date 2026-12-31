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

// The same choices as a model and an effort, the way every other agent's are
// given: { neon: { id: 'gemini-4-neon', efforts: ['low', …] }, … }.
export const AGY_DEFAULT_EFFORT = 'low'
export const AGY_CLOUD_FAMILIES = Object.freeze(AGY_CLOUD_MODELS.reduce((families, model) => {
  const [, id, name, effort] = /^(gemini-(?:4-)?([a-z]+))-([a-z]+)$/.exec(model)
  ;(families[name] ??= { id, efforts: [] }).efforts.push(effort)
  return families
}, {}))

// The exact ID a model and effort name, or null when the model is not one of
// Gemini cloud's. Accepts a family (`neon`), its ID (`gemini-4-neon`) or an
// exact ID, whose own effort another one may not contradict.
export function agyCloudModel(model, effort) {
  if (typeof model !== 'string') return null
  if (AGY_CLOUD_MODELS.includes(model)) {
    if (effort && !model.endsWith(`-${effort}`)) throw new Error(`model "${model}" already names its effort, which is not ${JSON.stringify(effort)}`)
    return model
  }
  const [name, family] = Object.entries(AGY_CLOUD_FAMILIES).find(([key, { id }]) => key === model || id === model) || []
  if (!family) return null
  const chosen = effort || AGY_DEFAULT_EFFORT
  if (!family.efforts.includes(chosen)) throw new Error(`model "${name}" has no effort ${JSON.stringify(chosen)}; it has ${family.efforts.join(', ')}`)
  return `${family.id}-${chosen}`
}
