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

/** sourceDir -> what was last read, good for as long as the tags are the same, and each pair of trees compared so far. */
const answers = new Map()

/**
 * What changed between each `[from, to]` pair of trees. One git for all of
 * them: on a busy machine starting one takes seconds, and there is a pair for
 * every tag.
 */
async function changesBetween(pairs, git) {
  const found = new Map(pairs.map(pair => [pair.join(' '), {}]))
  if (!pairs.length) return found
  const fields = (await git(['diff-tree', '--stdin', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--', ...TEXT], { input: pairs.map(pair => `${pair.join(' ')}\n`).join('') })).split('\0')
  let changes = null
  for (let i = 0; i + 1 < fields.length; i += 2) {
    // A pair is named on a line of its own, ahead of its first change.
    const lines = fields[i].split('\n'), [, , , blob, status] = lines.pop().split(' ')
    if (lines.length) changes = found.get(lines.at(-1))
    changes[fields[i + 1]] = status === 'D' ? null : blob.slice(0, SHORT)
  }
  return found
}

export function readCheckoutTags(sourceDir, run) {
  const last = answers.get(sourceDir) ?? { listed: null, answer: null, compared: new Map(), reading: null }
  answers.set(sourceDir, last)
  // History, Edits and a link can all ask at once.
  last.reading ??= read(sourceDir, run, last).finally(() => { last.reading = null })
  return last.reading
}

async function read(sourceDir, run, last) {
  const git = async (args, options) => (await run('git', args, { cwd: sourceDir, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, ...options })).stdout
  // The date is of the commit, not of the tag: a tag can be put on an old commit.
  const listed = await git(['for-each-ref', 'refs/tags', '--sort=creatordate', '--format=%(refname:strip=2)%00%(objecttype)%00%(objectname)%00%(tree)%00%(committerdate:unix)%00%(*objectname)%00%(*tree)%00%(*committerdate:unix)'])
  if (last.listed === listed) return last.answer
  const tags = listed.split('\n').filter(Boolean).map(line => {
    const [name, type, hash, tree, at, taggedHash, taggedTree, taggedAt] = line.split('\0')
    return type === 'tag' ? { name, named: true, commit: taggedHash, tree: taggedTree, at: Number(taggedAt) } : { name, named: false, commit: hash, tree, at: Number(at) }
  }).filter(tag => tag.tree && !tag.name.startsWith('shadow/'))
  const pairs = tags.map(({ tree }, i) => [tags[i - 1]?.tree ?? EMPTY_TREE, tree])
  const wanted = new Map(pairs.filter(([from, to]) => from !== to).map(pair => [pair.join(' '), pair]))
  const compared = await changesBetween([...wanted].filter(([key]) => !last.compared.has(key)).map(([, pair]) => pair), git)
  // Only the pairs there are now: tags that went take theirs with them.
  last.compared = new Map([...wanted.keys()].map(key => [key, compared.get(key) ?? last.compared.get(key)]))
  last.answer = { tags: tags.map(({ tree, ...tag }, i) => ({ ...tag, changes: last.compared.get(pairs[i].join(' ')) ?? {} })) }
  last.listed = listed
  return last.answer
}
