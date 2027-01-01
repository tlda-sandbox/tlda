import { element } from './icons.mjs'

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/

/**
 * The GitHub repositories this page can have been published from, likeliest
 * first. Its own address decides: what a file says about where it lives is
 * still there in somebody's copy of it, and would send them back to the original.
 */
export function repositoriesAt({ hostname, pathname }, named = '') {
  const owner = /^([\w-]+)\.github\.io$/i.exec(hostname)?.[1]
  if (!owner) return REPOSITORY.test(named) ? [named] : []
  const [first, ...rest] = pathname.split('/').slice(1)
  return [...(rest.length ? [`${owner}/${first}`] : []), `${owner}/${owner}.github.io`]
}

/** Where a repository's page is, or the repository itself when it has published none. */
const pageOf = ({ full_name: name, html_url: address, has_pages: published }) => {
  if (!published) return address
  const [owner, repository] = name.split('/')
  const host = `${owner.toLowerCase()}.github.io`
  return `https://${host}/${repository.toLowerCase() === host ? '' : `${repository}/`}`
}

/**
 * "Make a copy": GitHub's own page for forking the repository this page is
 * published from, or the folder as a download where there is none. Says beside
 * the title what this page is itself a copy of, as GitHub has it.
 */
export function copyButton({ named, edited, download, notices, bar }) {
  const words = { className: 'nb-button nb-text-button' }
  const [guess, ...others] = repositoriesAt(location, named)
  if (!guess) return element('button', { ...words, type: 'button', title: 'Download this notebook with everything it needs', onclick: download }, 'Make a copy')
  const forkOf = name => `https://github.com/${name}/fork`
  const link = element('a', { ...words, href: forkOf(guess), target: '_blank', rel: 'noopener', title: 'Copy this notebook’s repository to your GitHub account' }, 'Make a copy')
  link.addEventListener('click', () => {
    if (edited()) notices.error('The copy is of the page as published. To bring what you changed here, download it and put it in your copy.', { retry: download, label: 'Download' })
  })
  void (async () => {
    for (const name of [guess, ...others]) {
      const response = await fetch(`https://api.github.com/repos/${name}`, { credentials: 'omit' })
      if (response.status === 404) continue
      if (!response.ok) return
      const { parent } = await response.json()
      link.href = forkOf(name)
      if (parent) {
        bar.before(element('p', { className: 'nb-ui nb-copied-from' }, 'Copied from ', element('a', { href: pageOf(parent) }, parent.full_name), '.'))
      }
      return
    }
  })().catch(error => console.warn(`GitHub did not say where this notebook came from. ${error.message}`))
  return link
}
