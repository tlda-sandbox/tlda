// Shapes the paper's annotation tools can create, including grouped marks.
const annotations = new Set(['draw', 'highlight', 'arrow', 'line', 'geo', 'text', 'note', 'group', 'frame', 'av-sticky'])
export function isPaperAnnotation(shape) {
  return shape?.typeName === 'shape' && annotations.has(shape.type)
    && !shape.id.startsWith('shape:paper-lean-handle-')
}

// The same revision may be published with different roots, in different orders.
// Encode their tuple without path separators or ambiguous string delimiters.
export function paperDocumentKey({ project, revision, targets }) {
  if (typeof project !== 'string' || !project || typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)
    || !Array.isArray(targets) || !targets.length || targets.some(t => typeof t?.texBase !== 'string' || !t.texBase)) {
    throw new Error('Paper feedback needs a project, ordered publication roots and full source revision')
  }
  const bytes = new TextEncoder().encode(JSON.stringify([project, ...targets.map(t => t.texBase)]))
  const roots = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  return `paper-${roots}-${revision}`
}
