import { parentPort, workerData } from 'node:worker_threads'
import { readingBlocksIn } from './lean-reading.mjs'

const { source, root, documentRoots } = workerData
const readAccepted = paths => new Promise(resolve => { parentPort.once('message', resolve); parentPort.postMessage({ paths }) })
const refusals = []
const blocks = await readingBlocksIn(source, root, documentRoots, readAccepted, refusals)
parentPort.postMessage({ blocks, refusals })
parentPort.close()
