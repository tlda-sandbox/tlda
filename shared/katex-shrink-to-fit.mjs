// Shrink wide KaTeX display equations to fit their container width by scaling
// `.katex-display > .katex` font-size (KaTeX layout is 100% em-based, so line
// height, selection, and the 1px fraction-bar floor stay native).
// Normal-width equations stay untouched at 100%; equations narrower than
// `minScale` fall back to horizontal scroll.

export const DEFAULT_SCREEN_MIN_SCALE = 0.65
export const DEFAULT_PRINT_MIN_SCALE = 0.45

/**
 * Measure and fit `.katex-display` blocks inside `root` in batched read/write
 * phases (no read-after-write layout thrashing). Returns the number of blocks
 * scaled down below 100%.
 */
export function fitKatexDisplayEquations(root, { minScale = DEFAULT_SCREEN_MIN_SCALE, force = false } = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0
  const displays = root.querySelectorAll('.katex-display')
  if (!displays || displays.length === 0) return 0

  const pending = []
  let needsReset = false
  for (const display of displays) {
    const katex = display.querySelector(':scope > .katex') || display.querySelector('.katex')
    if (!katex) continue
    const avail = display.clientWidth
    if (!(avail > 0)) continue
    const widthKey = String(Math.round(avail))
    if (!force && display.dataset?.tldaFitWidth === widthKey) continue
    if (katex.style.fontSize) needsReset = true
    pending.push({ display, katex, avail, widthKey })
  }
  if (pending.length === 0) return 0

  if (needsReset) {
    for (const item of pending) {
      if (item.katex.style.fontSize) item.katex.style.fontSize = ''
    }
  }

  const plans = []
  for (const item of pending) {
    const natural = Math.max(item.katex.scrollWidth || 0, item.katex.offsetWidth || 0)
    plans.push({ ...item, natural })
  }

  let shrunk = 0
  for (const { display, katex, avail, widthKey, natural } of plans) {
    if (display.dataset) display.dataset.tldaFitWidth = widthKey
    if (natural > avail + 1) {
      const ratio = Math.max(minScale, (avail - 2) / natural)
      katex.style.fontSize = `${(ratio * 100).toFixed(2)}%`
      shrunk++
    } else if (katex.style.fontSize) {
      katex.style.fontSize = ''
    }
  }
  return shrunk
}

/**
 * Inline script for rendered Markdown documents (`server/lib/build-markdown.mjs`).
 * Fits wide `.katex-display` equations on load, font load, container resize
 * (via ResizeObserver, never on scroll), and browser print (`beforeprint`).
 */
export const KATEX_SHRINK_TO_FIT_SCRIPT = `<script data-tlda-transient>
(function(){
  var SCREEN_MIN = ${DEFAULT_SCREEN_MIN_SCALE};
  var PRINT_MIN = ${DEFAULT_PRINT_MIN_SCALE};
  function fitAll(minScale, force) {
    var list = document.querySelectorAll('.katex-display');
    if (!list.length) return;
    var pending = [];
    var needsReset = false;
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      var k = d.querySelector(':scope > .katex') || d.querySelector('.katex');
      if (!k) continue;
      var avail = d.clientWidth;
      if (!(avail > 0)) continue;
      var key = String(Math.round(avail));
      if (!force && d.dataset.tldaFitWidth === key) continue;
      if (k.style.fontSize) needsReset = true;
      pending.push({ d: d, k: k, avail: avail, key: key });
    }
    if (!pending.length) return;
    if (needsReset) {
      for (var j = 0; j < pending.length; j++) {
        if (pending[j].k.style.fontSize) pending[j].k.style.fontSize = '';
      }
    }
    for (var m = 0; m < pending.length; m++) {
      pending[m].natural = Math.max(pending[m].k.scrollWidth || 0, pending[m].k.offsetWidth || 0);
    }
    for (var n = 0; n < pending.length; n++) {
      var item = pending[n];
      item.d.dataset.tldaFitWidth = item.key;
      if (item.natural > item.avail + 1) {
        var ratio = Math.max(minScale, (item.avail - 2) / item.natural);
        item.k.style.fontSize = (ratio * 100).toFixed(2) + '%';
      } else if (item.k.style.fontSize) {
        item.k.style.fontSize = '';
      }
    }
  }
  var raf = 0;
  function schedule(force) {
    if (raf) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(function(){ raf = 0; fitAll(SCREEN_MIN, !!force); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function(){ schedule(true); }, { once: true });
  else schedule(true);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function(){ schedule(true); });
  if (typeof ResizeObserver === 'function' && document.body) {
    new ResizeObserver(function(){ schedule(false); }).observe(document.body);
  }
  window.addEventListener('beforeprint', function(){ fitAll(PRINT_MIN, true); });
  window.addEventListener('afterprint', function(){ schedule(true); });
})();
</script>`
