// The linked folders, for the daemon's agents' part. They are the papers'
// part's (daemon/papers-process.mjs); only that process writes the bindings
// file, and an operation that changes it has written it before it answers.
//
// What only reads the bindings file is answered here at once. The little else
// that agents need is a call to that part and returns a promise.
import { createGitSyncManager } from './git-sync-manager.mjs'

// Synchronous in the manager, and reading nothing but the bindings file and folders.
const ANSWERED_HERE = ['projectRemoteUrl', 'assertCanBindSource', 'getSourceDir', 'bindingStatus', 'bindingRecords', 'boundProjectNames', 'sourceFileForAbsolutePath']
const ASKED = ['runInteractive']

export function createPapers({ settings, ask, log }) {
  // Never given anything to watch: it only reads.
  const reader = createGitSyncManager({ ...settings, log })
  return Object.fromEntries([
    ...ANSWERED_HERE.map(op => [op, reader[op]]),
    ...ASKED.map(op => [op, (...args) => ask(op, ...args)]),
  ])
}
