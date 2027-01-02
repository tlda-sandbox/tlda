// The words in a note file, apart from the file around them. Small, because every
// file brings this with it.

// Said to whoever opens it in an editor, and to an AI that is given it.
export const BEFORE = `<!DOCTYPE html><meta charset="utf-8"><!--
This file is a note in Markdown that also opens as a web page. The note is everything from here down to "End of the note".
Any of it can be changed; open the file in a browser to see it. What follows the note is the finished page with its pictures, which the browser makes again.
--><script type="text/markdown" id="note">`
export const AFTER = '</script><!-- End of the note. -->'

export const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// A note can show HTML with a script in it. Only that would end the block early.
export const hide = text => text.replace(/<(\\*)(?=\/?script)/gi, '<$1\\')
export const unhide = text => text.replace(/<(\\*)\\(?=\/?script)/gi, '<$1')
/** What is in the block: the note, without the line ends that set it apart. */
export const noteOf = block => unhide(block.replace(/^\r?\n/, '').replace(/\r?\n$/, ''))

/** A short name for a text, to see whether it is still the same one. Line ends are an editor's own business. */
export function nameOf(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57
  for (const character of text.replace(/\r\n?/g, '\n')) {
    const code = character.codePointAt(0)
    a = Math.imul(a ^ code, 2654435761)
    b = Math.imul(b ^ code, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (b >>> 0).toString(16).padStart(8, '0') + (a >>> 0).toString(16).padStart(8, '0')
}

/**
 * The file, from its parts: the same whether tlda writes it or the notebook
 * saves itself. `load` is where the notebook is, and the hash of it; a file
 * without one can be read, and changed in an editor. `note` is the line that
 * names it, again, for when somebody's editor or AI left that out.
 */
export const fileText = ({ markdown, title, style, page, math, note = '', load = null }) => `${BEFORE}
${hide(markdown)}
${AFTER}
<title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${style}</style>
<div id="tools"></div>
<main id="page" data-of="${nameOf(markdown)}"${note ? ` data-note="${escapeHtml(note)}"` : ''}>
${page.trim()}
</main>
${math ? `<style id="math">${math}</style>\n` : ''}${load ? `<script src="${escapeHtml(load.src)}" integrity="${load.integrity}" crossorigin="anonymous" onerror="document.getElementById('tools').textContent='Changing it on this page needs a connection.'"></script>\n` : ''}`
