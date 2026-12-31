/** Every `$…$` and `$$…$$` in a piece of Markdown. */
export function texRanges(text) {
  return [...text.matchAll(/\$\$([\s\S]+?)\$\$|(?<![\\$])\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)/g)]
    .map(match => ({ from: match.index, to: match.index + match[0].length, tex: match[1] ?? match[2], display: match[1] !== undefined }))
}
