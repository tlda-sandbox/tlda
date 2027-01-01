export const DOC_VIEWER_STATE_SHAPE_ID = 'shape:doc-viewer-state--sentinel'
export const DECK_POSITION_SIGNAL = 'signal:deck-position'

/**
 * @typedef {object} DeckPosition
 * @property {string} shapeId
 * @property {number} index
 * @property {number} current
 * @property {number} generation
 * @property {string} viewerId
 * @property {number} sequence
 */

/** @param {unknown} value @returns {DeckPosition | null} */
export function readDeckPosition(value, allowLegacy = false) {
  if (!value || typeof value !== 'object') return null
  const { shapeId, index, current, generation, viewerId, sequence } = /** @type {DeckPosition} */ (value)
  if (typeof shapeId !== 'string' || !shapeId.startsWith('shape:') ||
      !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(current) || current < 0) return null
  if (allowLegacy && generation === undefined && viewerId === undefined && sequence === undefined) {
    return { shapeId, index, current, generation: 0, viewerId: '', sequence: 0 }
  }
  if (!Number.isSafeInteger(generation) || generation <= 0 ||
      typeof viewerId !== 'string' || !viewerId ||
      !Number.isSafeInteger(sequence) || sequence <= 0) return null
  return { shapeId, index, current, generation, viewerId, sequence }
}

/**
 * Compare presentation sessions first and presses within a session last.
 * The viewer ID breaks ties when two presenters start from the same generation.
 * @param {DeckPosition} candidate
 * @param {DeckPosition | null} previous
 */
export function isLaterDeckPosition(candidate, previous) {
  if (!previous) return true
  if (candidate.generation !== previous.generation) return candidate.generation > previous.generation
  if (candidate.viewerId !== previous.viewerId) return candidate.viewerId > previous.viewerId
  return candidate.sequence > previous.sequence
}
