#!/usr/bin/env node
import fs from 'fs'
import path from 'path'

import { ROOT, trackedSourceFiles } from './lib/tracked-source.mjs'

const CHECK_ROOTS = ['agent-launch', 'mcp-server', 'server', 'shared', 'src']
const SOURCE_FILE = /\.(mjs|js|ts|tsx)$/
const PROHIBITED = [
  'shared/lineage-name.mjs',
  'prettyNameForFriendlyName',
  'baseName(',
  'nameForPhase',
  'phaseFromName',
  'ALL_PHASES',
  'assignPhase',
  'retireFromLineage',
  'getLineageDay',
  'lineage-retire',
]

// Which files are source: `bin/lib/tracked-source.mjs`, which asks Git rather
// than walking the tree. The walk this replaced descended into
// `server/projects/`, 8.1 GB of gitignored document data, reading every file in
// it on every lint run.
const hits = []
for (const rel of trackedSourceFiles({ roots: CHECK_ROOTS, match: SOURCE_FILE })) {
  if (rel === 'bin/lineage-name-derivation-guard.mjs') continue
  const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/)
  lines.forEach((line, index) => {
    for (const needle of PROHIBITED) {
      if (line.includes(needle)) hits.push(`${rel}:${index + 1}: ${needle}`)
    }
  })
}

if (hits.length) {
  console.error('Lineage names are opaque server/app data; found retired derivation surface:')
  for (const hit of hits) console.error(`  ${hit}`)
  process.exit(1)
}
