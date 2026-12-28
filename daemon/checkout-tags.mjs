/**
 * The Git tags in somebody's checkout, for the history scrubber, which finds
 * the build each one is of.
 *
 * A tag is on the author's own commit, and a build has a hash of its own, so
 * what they have in common is their text. Each tag comes with the text files
 * that differ from the tag before it: neighbours share nearly all of them, and
 * a paper can have hundreds of tags and hundreds of files.
 *
 * `shadow/*` tags are the app's record of builds, not anybody's names.
 */
const TEXT = ['*.tex', '*.qmd', '*.md']
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
/** Enough of a file's hash to compare it by. */
const SHORT = 12

/** sourceDir -> the last answer, good for as long as the tags are the same. */
const answers = new Map()

export async function readCheckoutTags(sourceDir, run) {
  const git = async args => (await run('git', args, { cwd: sourceDir, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout
  // The date is of the commit, not of the tag: a tag can be put on an old commit.
  const listed = await git(['for-each-ref', 'refs/tags', '--sort=creatordate', '--format=%(refname:strip=2)%00%(objecttype)%00%(objectname)%00%(tree)%00%(committerdate:unix)%00%(*objectname)%00%(*tree)%00%(*committerdate:unix)'])
  const known = answers.get(sourceDir)
  if (known?.listed === listed) return known.answer
  const tags = listed.split('\n').filter(Boolean).map(line => {
    const [name, type, hash, tree, at, taggedHash, taggedTree, taggedAt] = line.split('\0')
    return type === 'tag' ? { name, named: true, commit: taggedHash, tree: taggedTree, at: Number(taggedAt) } : { name, named: false, commit: hash, tree, at: Number(at) }
  }).filter(tag => tag.tree && !tag.name.startsWith('shadow/'))
  let last = EMPTY_TREE
  const answer = { tags: [] }
  for (const { tree, ...tag } of tags) {
    const changes = {}
    if (tree !== last) {
      const fields = (await git(['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', last, tree, '--', ...TEXT])).split('\0')
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const [, , , blob, status] = fields[i].split(' ')
        changes[fields[i + 1]] = status === 'D' ? null : blob.slice(0, SHORT)
      }
    }
    last = tree
    answer.tags.push({ ...tag, changes })
  }
  answers.set(sourceDir, { listed, answer })
  return answer
}
