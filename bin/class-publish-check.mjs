import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()

export function checkPublication(root, scope, course, rendered = []) {
  const homework = rendered.filter(page => /^static\/book\/homework\/[\w.-]+\.html$/.test(page))
  const tree = execFileSync('python3', ['-I', '-B', join(import.meta.dirname, 'class-publish-check.py'), root, scope,
    course || '', ...homework],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
  if (!/^[0-9a-f]{40}$/.test(tree) || git(root, 'write-tree') !== tree) {
    throw new Error('The staged tree differs from the checked publication')
  }
  return tree
}

// Use the verified object as the push source even if HEAD moves afterwards.
export function checkedCommit(root, tree) {
  const head = git(root, 'rev-parse', 'HEAD')
  if (git(root, 'rev-parse', head + '^{tree}') !== tree) {
    throw new Error('The publication commit differs from the checked tree. Nothing pushed.')
  }
  return head
}
