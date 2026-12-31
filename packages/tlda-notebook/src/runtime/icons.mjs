// One 16px line-icon set, inline so controls look the same on a bare Quarto
// page and inside the app's overlay, with no icon font to load or copy.
const PATHS = {
  play: '<path d="M5 3.2v9.6l7.6-4.8z" fill="currentColor" stroke-linejoin="round"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor"/>',
  playAll: '<path d="M2.5 3.5v9l5.5-4.5zM8.5 3.5v9L14 8z" fill="currentColor" stroke-linejoin="round"/>',
  playAbove: '<path d="M4 2.5h8M6 6v7.5l6-3.75z" stroke-linejoin="round"/>',
  split: '<circle cx="4.2" cy="12" r="1.8"/><circle cx="11.8" cy="12" r="1.8"/><path d="M5.2 10.5 11 2M10.8 10.5 5 2"/>',
  mergeUp: '<path d="M8 13V4M4.5 7.2 8 3.7l3.5 3.5"/>',
  mergeDown: '<path d="M8 3v9M4.5 8.8 8 12.3l3.5-3.5"/>',
  close: '<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>',
  plus: '<path d="M8 2.5v11M2.5 8h11"/>',
  image: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.6" cy="6.3" r="1.1"/><path d="m2.5 11.7 3.4-3.2 2.4 2 2.7-2.9 2.8 2.8"/>',
  camera: '<path d="M2 5.5A1.5 1.5 0 0 1 3.5 4h1.3l1-1.5h4.4l1 1.5h1.3A1.5 1.5 0 0 1 14 5.5v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/><circle cx="8" cy="8.3" r="2.3"/>',
  pdf: '<path d="M4 1.8h5.5L12.5 5v9.2H4z"/><path d="M9.5 1.8V5h3M6 8.5h4.5M6 11h4.5"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M10.5 3.3v-.1A1.2 1.2 0 0 0 9.3 2.5H3.7a1.2 1.2 0 0 0-1.2 1.2v5.6a1.2 1.2 0 0 0 1 1.2"/>',
  check: '<path d="m3 8.5 3.3 3.3L13 4.7"/>',
  alert: '<circle cx="8" cy="8" r="6"/><path d="M8 4.8v3.7M8 10.9v.2"/>',
  insert: '<path d="M6 2.5h4M8 2.5v11M6 13.5h4M3 8h2M11 8h2"/>',
  crop: '<path d="M4.5 1.5v10h10M1.5 4.5h10v10"/>',
  adjust: '<path d="M2 5h7M12.5 5H14M2 11h1.5M7 11h7"/><circle cx="10.7" cy="5" r="1.7"/><circle cx="5.2" cy="11" r="1.7"/>',
  trash: '<path d="M2.5 4.3h11M6 4V2.5h4V4M4 4.5l.6 9h6.8l.6-9"/>',
  save: '<path d="M4 2.5h8v11L8 10.5l-4 3zM8 4.7v3.6M6.2 6.5h3.6"/>',
  saveCopy: '<rect x="3" y="3" width="10" height="11" rx="1.2"/><path d="M6 3V1.8h4V3M8 6v5M5.5 8.5h5"/>',
  download: '<path d="M8 2.5v7.5M4.7 7 8 10.2 11.3 7M2.5 13.5h11"/>',
  restore: '<path d="M3 3v3.5h3.5M3.3 6.3A5.3 5.3 0 1 1 2.8 9.5"/>',
  code: '<path d="m5 4.5-3.5 3.5L5 11.5M11 4.5l3.5 3.5-3.5 3.5M9.3 3l-2.6 10"/>',
  more: '<path d="M3.5 8h.01M8 8h.01M12.5 8h.01" stroke-width="2.2"/>',
  chevronDown: '<path d="m4 6 4 4 4-4"/>',
  chevronUp: '<path d="m4 10 4-4 4 4"/>',
  resize: '<path d="M13.5 6.5v7h-7M13.5 13.5 8.5 8.5"/>',
}

export function icon(name, doc = document) {
  const holder = doc.createElement('span')
  holder.className = 'nb-icon'
  holder.setAttribute('aria-hidden', 'true')
  holder.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${PATHS[name]}</svg>`
  return holder
}

export function element(tag, properties = {}, ...children) {
  const doc = properties.doc || document
  const node = doc.createElement(tag)
  for (const [name, value] of Object.entries(properties)) {
    if (name === 'doc' || value === undefined || value === null) continue
    if (name === 'data') Object.assign(node.dataset, value)
    else if (name.startsWith('aria-') || name === 'role') node.setAttribute(name, value)
    else node[name] = value
  }
  node.append(...children.filter(child => child !== null && child !== undefined))
  return node
}

export function iconButton(name, label, onClick, { doc = document, className = '' } = {}) {
  const button = element('button', { doc, type: 'button', title: label, className: `nb-button ${className}`.trim() }, icon(name, doc))
  button.setAttribute('aria-label', label)
  // Keep the caret and the open editor where they are.
  button.addEventListener('mousedown', event => event.preventDefault())
  if (onClick) button.addEventListener('click', onClick)
  return button
}

export function setIcon(button, name) {
  button.querySelector('.nb-icon')?.replaceWith(icon(name, button.ownerDocument))
}
