// xr-hyper names a companion by its build filename. A web URL, directory
// path or a link without a destination is not a reference between roots.
export function paperTargetLink(href) {
  const match = /^(?:file:)?(?:\.\/)?([^:/?#]+)\.(?:dvi|pdf)#(.+)$/i.exec(href)
  return match ? { target: match[1], anchor: match[2] } : null
}
