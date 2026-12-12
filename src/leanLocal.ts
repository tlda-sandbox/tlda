/**
 * A local's binding and its uses, lit where they stand in its item: the first
 * occurrence is where Lean binds it (a `variable` line above the declaration,
 * or the quantifier that introduces it), outlined; the rest are tinted. Nothing
 * moves and nothing opens.
 */
export function showLeanLocal(el: HTMLElement, durationMs = 1800) {
  const name = el.dataset.leanBound
  if (!name) return
  const scope = el.closest<HTMLElement>('.lean-item, .lean-decl, template') ?? el.closest<HTMLElement>('pre') ?? el.ownerDocument.body
  const uses = Array.from(scope.querySelectorAll<HTMLElement>('[data-lean-bound]')).filter(use => use.dataset.leanBound === name)
  const restore = uses.map(use => {
    const { background, outline, borderRadius, transition } = use.style
    use.style.transition = 'background-color 0.2s ease'
    use.style.background = 'rgba(255, 201, 64, 0.45)'
    use.style.borderRadius = '2px'
    return () => Object.assign(use.style, { background, outline, borderRadius, transition })
  })
  if (uses[0]) uses[0].style.outline = '1.5px solid rgba(201, 138, 0, 0.9)'
  window.setTimeout(() => { for (const undo of restore) undo() }, durationMs)
}
