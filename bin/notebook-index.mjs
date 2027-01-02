#!/usr/bin/env node
// The notebook site's index: its wording, its frozen editions, its data and
// its pages. Every command works on one checkout of the notebook repository
// and writes only inside it; nothing is committed or pushed.
//
//   notebook-index seed    --repo <dir>
//       Read the hand-written site/index.html into notebook.json, once, so its
//       titles and headings survive the generated index replacing that page.
//   notebook-index freeze  --repo <dir> --paper <path>
//       Keep site/<path>/ as site/editions/<path>/<rev12>/ before a later
//       revision of that paper is staged over it.
//   notebook-index data    --repo <dir> [--ref origin/main] [--server <url>]
//                          [--publishing-at <ISO timestamp with time zone>]
//       Write site/notebook-index.json: papers newest edit first, their
//       labels, pushed editions and edit dots up to the published revision,
//       followed by the reading inbox in its listed order.
//       Only supply a publication time for a new paper edition being staged
//       with this index. It never overrides a date already recorded by Git.
//   notebook-index stage   --repo <dir> --dist <client dist> [--base /notebook/]
//       Put the built index and compare pages at the site root.
//
// `data` reads the tlda server with the read token in TLDA_TOKEN_READ, or the
// configured token otherwise. It does not fetch: --ref names what was pushed
// as of this checkout's last fetch.
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { tldaFetch } from '../shared/http-client.mjs'
import {
  CONFIG_FILE, SITE_DIR, buildIndexData, freezeEdition, seedConfigFromIndex, siteBasePath, stageIndexPages, writeIndexData,
} from '../cli/lib/notebook-site.mjs'

const [command, ...rest] = process.argv.slice(2)
const { values } = parseArgs({ args: rest, options: {
  repo: { type: 'string' }, paper: { type: 'string' }, ref: { type: 'string' }, server: { type: 'string' },
  dist: { type: 'string' }, base: { type: 'string' }, 'publishing-at': { type: 'string' },
} })
const fail = message => { process.stderr.write(`notebook-index: ${message}\n`); process.exit(2) }
if (!values.repo) fail('--repo <notebook repository checkout> is required')
const repo = resolve(values.repo)

const commands = {
  async seed() {
    const file = join(repo, CONFIG_FILE)
    if (existsSync(file)) fail(`${file} already exists; seeding reads the hand-written index only once`)
    const config = seedConfigFromIndex(await readFile(join(repo, SITE_DIR, 'index.html'), 'utf8'))
    await writeFile(file, `${JSON.stringify(config, null, 2)}\n`)
    return { config: file, author: config.author, title: config.title, labels: config.labels.map(label => label.name), papers: config.papers }
  },
  async freeze() {
    if (!values.paper) fail('--paper <folder under site/> is required')
    return freezeEdition({ repo, path: values.paper })
  },
  async data() {
    const token = process.env.TLDA_TOKEN_READ
    const fetchJson = (path, options = {}) => tldaFetch(path, { timeoutMs: 30000, ...options, ...(values.server ? { server: values.server } : {}), ...(token ? { token } : {}) })
    const { data, report } = await buildIndexData({ repo, ref: values.ref || 'origin/main', fetchJson, publishingAt: values['publishing-at'] })
    const file = await writeIndexData(repo, data)
    return {
      data: file,
      papers: data.papers.map(paper => ({
        path: paper.path, lastEdit: new Date(paper.lastEdit).toISOString(), labels: paper.labels,
        editions: paper.editions.map(edition => `${edition.revision.slice(0, 7)} ${edition.publishedAt}${edition.href ? '' : ' (not kept)'}`),
        dots: paper.edits ? paper.edits.commits.reduce((sum, commit) => sum + commit.changedPages.length, 0) : 0,
      })),
      ...(data.inbox ? { inbox: data.inbox.length } : {}),
      ...report,
    }
  },
  async stage() {
    if (!values.dist) fail('--dist <client build directory> is required')
    const basePath = values.base || await siteBasePath(repo)
    const { pages, assets } = await stageIndexPages({ repo, distDir: resolve(values.dist), basePath })
    return { basePath, pages, assets: assets.length }
  },
}

if (!Object.hasOwn(commands, command)) fail(`unknown command ${JSON.stringify(command)}; use seed, freeze, data or stage`)
try {
  const receipt = await commands[command]()
  console.log(JSON.stringify(receipt, null, 2))
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exit(1)
}
