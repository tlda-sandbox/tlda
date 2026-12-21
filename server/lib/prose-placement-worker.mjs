import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { placeProse } from './prose-placement.mjs'

const { dir, targets, text, spans, retry } = workerData
const groups = spans.map(() => ({ paper: [], pendingPaper: [] }))
for (const { texBase, records } of targets) {
  const filename = page => texBase + '-page-' + page + '.svg'
  const placed = await placeProse(text, spans, records, page => readFile(join(dir, filename(page))), retry)
  for (const [i, { rows, pending }] of placed.entries()) {
    for (const { page, ...row } of rows) groups[i].paper.push({ ...row, filename: filename(page) })
    for (const { page, ...span } of pending) groups[i].pendingPaper.push({ ...span, filename: filename(page) })
  }
}
parentPort.postMessage(groups)
