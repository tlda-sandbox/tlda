import MarkdownIt from 'markdown-it'

const markdown = new MarkdownIt({ html: true })

export function signalsLinkedPaths(source, route) {
  const paths = new Set()
  function collect(target) {
    if (!target) return
    try {
      const pathname = decodeURIComponent(new URL(target, 'https://example.invalid/').pathname)
      const relative = !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)
      if (pathname.startsWith(`${route}/`)) paths.add(pathname.slice(route.length + 1))
      else if (relative) paths.add(pathname.slice(1))
    } catch { /* An invalid target cannot name a draft file. */ }
  }
  function visit(token) {
    if (token.type === 'image') collect(token.attrGet('src'))
    if (token.type === 'link_open') collect(token.attrGet('href'))
    if (token.type === 'html_inline' || token.type === 'html_block') {
      const html = token.content.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      for (const tag of html.matchAll(/<(?:img|a)\b[^>]*>/gi)) {
        for (const attribute of tag[0].matchAll(/\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
          collect(attribute[1] ?? attribute[2] ?? attribute[3])
        }
      }
    }
    token.children?.forEach(visit)
  }
  markdown.parse(source, {}).forEach(visit)
  return paths
}

export function signalsImageLinked(source, path, route) {
  return signalsLinkedPaths(source, route).has(path)
}

export function signalsLinkedImageMessage(name) {
  return `${name} is linked in the draft. Remove its link from the answer before removing it from the library.`
}
