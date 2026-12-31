/**
 * A tag in somebody's checkout as a version of the project, when the project
 * was never like that: a commit of its own, with no parent, holding only what
 * the project's documents use. It goes to the server the way a checkout's
 * history does when it is linked, and starts no build; the server keeps it out
 * of the project's history (server/lib/side-versions.mjs).
 *
 * The same tag on the same commit gives the same version every time.
 */
import { readCheckoutTags } from './checkout-tags.mjs'

/** `documentsOf(commit)` is the build tree of the project's documents there, and `send(commit)` pushes one. */
export async function sendTagVersion({ sourceDir, name, run, documentsOf, send }) {
  const tag = (await readCheckoutTags(sourceDir, run)).tags.find(tag => tag.name === name)
  if (!tag) throw new Error(`There is no Git tag “${name}” in ${sourceDir}`)
  const git = async (args, env = process.env) => (await run('git', args, { cwd: sourceDir, encoding: 'utf8', timeout: 30_000, env })).stdout.trim()
  const tree = await git(['rev-parse', `${await documentsOf(tag.commit)}^{tree}`])
  const who = { NAME: 'tlda', EMAIL: 'tlda@localhost', DATE: `${tag.at} +0000` }
  const commit = await git(['commit-tree', tree, '-m', `Tagged ${name}`], {
    ...process.env, ...Object.fromEntries(Object.entries(who).flatMap(([key, value]) => [[`GIT_AUTHOR_${key}`, value], [`GIT_COMMITTER_${key}`, value]])),
  })
  await send(commit)
  return { commit, at: tag.at }
}
