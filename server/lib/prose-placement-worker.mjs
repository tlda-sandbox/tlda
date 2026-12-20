import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { placeProse } from './prose-placement.mjs'

const { dir, targets, text, spans } = workerData
const paper = spans.map(() => [])
for (const { texBase, records } of targets) {
  const filename = page => texBase + '-page-' + page + '.svg'
  const groups = await placeProse(text, spans, records, page => readFile(join(dir, filename(page))))
  for (const [i, rows] of groups.entries()) {
    for (const { page, ...row } of rows) paper[i].push({ ...row, filename: filename(page) })
  }
}
parentPort.postMessage(paper)
