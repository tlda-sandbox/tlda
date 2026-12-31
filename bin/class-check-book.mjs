#!/usr/bin/env node
// Private rehearsal only. No live bindings, remote, credentials, commit or push.
// node bin/class-check-book.mjs <course-commit> [--plan | --job <allocation> [--pair] | --reuse <sha256> --pair]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, cpSync, createReadStream, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectHtmlArtifactPaths } from '../cli/lib/html-artifact-files.mjs'
import { BOOK_MANIFEST_FILES } from '../server/lib/tlda-manifest.mjs'
import { deriveCourseBookSpec } from '../shared/course-book-spec.mjs'
import { ROOT_REDIRECT, staticDocumentLinks } from '../shared/publication-redirects.mjs'
import { wantsReaderCompanion } from '../shared/qmd-deck-roots.mjs'
import { checkPublication } from './class-publish-check.mjs'
import { copyHomeworkCompanions, homeworkAsset, placeMissingImages } from './class-publish-images.mjs'

const bin = import.meta.dirname
const read = path => readFileSync(path, 'utf8')
const remove = path => rmSync(path, { recursive: true, force: true })
const git = (dir, ...args) => execFileSync('git', ['--no-replace-objects', '-C', dir, ...args],
  { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trimEnd()
const run = (command, ...args) => execFileSync(command, args, { stdio: 'inherit' })

function snapshot(repo, commit, dir) {
  // Never archive the rest of the checkout (agent settings, credentials,
  // private notes, old renders and caches are not course inputs).
  const inputs = git(repo, 'ls-tree', '-rz', '--name-only', commit).split('\0').filter(name =>
    !/(^|\/)\.|\.(?:rmarkdown|md|pem)$|credential/i.test(name)
    && (/^(bin|_extensions|chapters|decks|homework|exams|data|shared|shared-code|shared-assets|katex-assets|lectures\/figs)\//.test(name)
      || /^(?:index|part[\w-]+|references|(?:lectures\/)?shared[\w-]*|lectures\/(?:ca-income|ga-turnout))\.qmd$/.test(name)
      || /^(?:_quarto(?:-reader|-slides)?\.yml|class\.scss|classroom-index\.js|next-class\.js|assets|figs)$/.test(name)))
  const archive = join(dirname(dir), 'source.tar')
  git(repo, '--literal-pathspecs', 'archive', '--output=' + archive, commit, '--', ...inputs)
  mkdirSync(dir)
  run('python3', '-I', '-c', 'import tarfile,sys; tarfile.open(sys.argv[1]).extractall(sys.argv[2],filter="data")', archive, dir)
  remove(archive)
  return Object.fromEntries(inputs.filter(name => name.endsWith('.qmd') && existsSync(join(dir, name)))
    .map(name => [name, read(join(dir, name))]))
}

export async function bookPlan(dir, sourceFiles, chapters = []) {
  const spec = await deriveCourseBookSpec(dir, { sourceFiles })
  // A chapter, part introduction or reference page may be linked only
  // through book navigation. Render those from this revision as well.
  // Only the generator selects assignment and solution releases.
  for (const source of chapters) {
    if (!/^(?:chapters\/[\w-]+|part[\w-]+|references)\.qmd$/.test(source) || !Object.hasOwn(sourceFiles, source)) {
      throw new Error('Missing or invalid standalone chapter ' + source)
    }
    if (!spec.outputs.some(row => row.source === source)) {
      spec.outputs.push({ source, file: source.replace(/\.qmd$/, '.html') })
    }
  }
  const outputs = spec.outputs.map(({ source, file }) => {
    if (!/^(?:(?:decks|homework|exams|chapters)\/)?[\w.-]+\.html$/.test(file)
        || !Object.hasOwn(sourceFiles, source) || source.startsWith('_library/')) {
      throw new Error('Unsupported book member ' + source + ' → ' + file)
    }
    const reader = file.startsWith('decks/') && wantsReaderCompanion(dir, source)
    // Quarto can omit a title-only part or an empty bibliography from
    // search. Never make the index optional for a chapter or assignment.
    const text = sourceFiles[source].trim()
    if ((/^part[\w-]+\.qmd$/.test(source) && /^---\s+title:[^\n]+\n---$/.test(text))
        || (source === 'references.qmd' && /^# [^\n]+\s+::: \{#refs\}\s+:::$/.test(text))) {
      return { source, file, reader, searchOptional: true }
    }
    return { source, file, reader }
  })
  const assets = spec.assets
  if (assets.some(file => !/^(homework|exams)\/handouts\/[\w.-]+\.(zip|pdf)$/.test(file))) {
    throw new Error('Unsupported course download in ' + JSON.stringify(assets))
  }
  const pages = outputs.flatMap(row => row.reader ? [row.file, 'readers/' + row.file] : [row.file])
  const handouts = outputs.filter(row => /^(homework|exams)\//.test(row.file) && !row.file.endsWith('-solutions.html'))
    .map(row => row.source.replace('/', '/handouts/').replace(/\.qmd$/, '-handout.zip'))
  const expected = new Set([...pages, ...handouts, ...assets])
  const missing = spec.links.filter(link => !expected.has(link.replace(/\.qmd$/, '.html')))
  if (!pages.includes('index.html') || new Set(pages).size !== pages.length || missing.length) {
    throw new Error('Incomplete or duplicate course plan. Missing links ' + JSON.stringify(missing))
  }
  writeFileSync(join(dir, 'index.qmd'), spec.indexText)
  return { outputs, assets, pages, handouts }
}

const job = [
  'set -euo pipefail', 'umask 077',
  'stage=$(mktemp -d)', 'trap \'rm -rf -- "$stage"\' EXIT', 'cd "$stage"',
  'echo "Slurm $SLURM_JOB_ID rendering $1 on $(hostname) at $(date -u)" >&2',
  'export PATH="$2:$PATH" R_LIBS="$3/lib" LD_LIBRARY_PATH="$3/native:${LD_LIBRARY_PATH:-}"',
  'export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 RCPP_PARALLEL_NUM_THREADS=1',
  'export QUARTO_DISABLE_CHECK_FOR_UPDATES=true PYTHONDONTWRITEBYTECODE=1',
  'tar -xzf -', 'node --version >&2', 'quarto --version >&2',
  'resume=()',
  'if [[ -n "$5" ]]; then',
  '  folder="$HOME/qtm-runs/course-book-$5"',
  '  mkdir -p "$folder"',
  '  exec 9>"$folder/lock"',
  '  flock -n 9 || { echo "Cannot lock $folder for Slurm $SLURM_JOB_ID" >&2; exit 1; }',
  '  echo "Saving complete pages in $folder" >&2',
  '  resume=("$folder")',
  'fi',
  '(cd course && python3 -B ../class-render-book.py "$4" "${resume[@]}") >&2',
  'tar -czf - -C result .',
].join('\n')

export function renderArgs(work, commit, settings, allocation) {
  const { nodeDir, rRoot, appDir } = settings
  const name = 'course-book-' + commit.slice(0, 9)
  const options = allocation
    ? ['--direct', '--', 'srun', '--jobid=' + allocation, '--overlap', '--ntasks=1', '--cpus-per-task=2', '--mem=12G']
    : ['--cpus', '2', '--mem', '12G', '--time', '03:00:00']
  // A replacement allocation must see precisely the same inputs. The course
  // snapshot is pinned by Git, except for the generated schedule.
  const key = allocation ? createHash('sha256')
    .update(JSON.stringify([commit, nodeDir, rRoot, appDir]))
    .update(readFileSync(fileURLToPath(import.meta.url)))
    .update(readFileSync(join(bin, 'class-render-book.py')))
    .update(readFileSync(join(work, 'plan.json')))
    .update(readFileSync(join(work, 'course/index.qmd')))
    .digest('hex') : ''
  return [...options, '--job-name', name, '--', 'bash', '-c', job, 'course-book', commit, nodeDir, rRoot, appDir, key]
}

function render(work, commit, settings, allocation) {
  const input = join(work, 'input.tar.gz'), output = join(work, 'output.tar.gz')
  run('tar', '-czf', input, '-C', work, 'course', 'plan.json', '-C', bin, 'class-render-book.py')
  const stdin = openSync(input, 'r'), stdout = openSync(output, 'wx')
  try {
    execFileSync('qtm-run', renderArgs(work, commit, settings, allocation), { stdio: [stdin, stdout, 'inherit'] })
  } finally {
    closeSync(stdin)
    closeSync(stdout)
  }
  return output
}

async function pairedRender(work, commit, settings, allocation, reuse) {
  // Both destinations must use the same complete transport. Bind a later
  // private check to the source, renderer, generated plan AND payload bytes.
  const key = renderArgs(work, commit, settings, allocation || '1').at(-1)
  const archive = join(dirname(work), 'render-' + key + '.tar.gz')
  if (!reuse) linkSync(render(work, commit, settings, allocation), archive)
  if (realpathSync(archive) !== archive || !statSync(archive).isFile()) throw new Error('Invalid private render ' + archive)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(archive)) hash.update(chunk)
  const digest = hash.digest('hex')
  if (reuse && reuse !== digest) throw new Error('Private render has SHA-256 ' + digest + ', expected ' + reuse)
  console.log('Private render ' + archive + ' SHA-256 ' + digest)
  return archive
}

function extract(work, output) {
  const result = join(work, 'rendered')
  mkdirSync(result)
  run('python3', '-I', '-c', [
    'import tarfile,sys', 'with tarfile.open(sys.argv[1]) as archive:',
    '    for item in archive:',
    '        if not (item.isdir() or item.isfile()): raise ValueError(item.name)',
    '        archive.extract(item,sys.argv[2],filter="data")',
  ].join('\n'), output, result)
  return result
}

// An isolated Git index and object store, with read-only access to the
// issued blobs. The publisher checks its real staged tree and workflow.
function prepareSite(stage, issued, base) {
  const objects = git(issued, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
  git(dirname(stage), 'init', '--quiet', stage)
  writeFileSync(join(stage, '.git/objects/info/alternates'), objects + '\n')
  git(stage, 'update-ref', '--no-deref', 'HEAD', base)
  git(stage, 'read-tree', base)
  git(stage, 'checkout-index', '--all')
}

export function checkFreshOutputs(result, plan) {
  const files = new Set([...plan.pages, ...plan.assets, ...plan.handouts])
  for (const name of ['index.html', 'book/search.json', ...Array.from(files, file => 'book/' + file)]) {
    const file = statSync(join(result, name), { throwIfNoEntry: false })
    if (!file?.isFile() || !file.size) throw new Error('Missing fresh render ' + name)
  }
  const rows = JSON.parse(read(join(result, 'book/search.json')))
  const expected = new Set(plan.pages.filter(file => !/^(?:readers\/)?decks\//.test(file)))
  const indexed = new Set(rows.map(row => row.href.split('#')[0]))
  for (const { file, searchOptional } of plan.outputs ?? []) {
    if (searchOptional && !indexed.has(file)) expected.delete(file)
  }
  if (new Set(rows.map(row => row.href)).size !== rows.length
      || expected.size !== indexed.size || [...expected].some(file => !indexed.has(file))) {
    throw new Error('The search index does not match the fresh book pages')
  }
}

function bookLinks(stage, plan) {
  return collectHtmlArtifactPaths(stage, {
    mainFiles: ['static/index.html', ...plan.pages.map(name => 'static/book/' + name)],
  })
}

// Only the private whole-book build replaces the issued inventory. Keep
// linked material, but never resurrect a retired chapter or an old key.
export function omittedBookFiles(plan, issued, linked) {
  const selected = new Set([...plan.pages, ...plan.assets, ...plan.handouts])
  const linkedFiles = new Set(linked.map(file => file.replace(/^app\//, 'static/')))
  const omitted = []
  for (const file of issued) {
    if (!file.startsWith('static/book/')) continue
    const name = file.slice('static/book/'.length)
    if (selected.has(name)) continue
    const page = /^(?:(?:chapters|decks|readers\/decks|homework|exams)\/)?[\w.-]+\.html$/.test(name)
    const download = /^(?:(?:homework|exams)\/handouts|supplemental)\/[^/]+$/.test(name)
    if (!page && !download && !homeworkAsset(name)) continue
    if (linkedFiles.has(file)) {
      if (name.startsWith('chapters/') || /-solutions\./.test(name)) {
        throw new Error('A published page still links to the withheld file ' + file)
      }
      continue
    }
    omitted.push(file)
  }
  return omitted
}

// Quarto leaves unresolved source links in some part introductions and
// homework. Use only the current book, never a chapter left in the old site.
export function chapterLinks(html, page, pages) {
  return html.replace(/(<a\b[^>]*?\bhref=)(["'])(?:chapters\/)?(chapter-[\w-]+)\.qmd([?#][^"']*)?\2/gi,
    (whole, open, quote, stem, suffix) => {
      const chapter = 'chapters/' + stem + '.html'
      const target = pages.includes(chapter) ? chapter : 'readers/decks/' + stem + '-slides.html'
      if (!pages.includes(target)) return whole
      return open + quote + posix.relative(posix.dirname(page), target) + (suffix || '') + quote
    })
}

// Only the old standalone slides carried both inline figures and an
// external figure directory. Check the final tree, including the other
// decks and the reader, before dropping any of those external files.
export function unusedDeckFiles(stage) {
  const files = git(stage, 'ls-files', '-z').split('\0').filter(Boolean)
  const mainFiles = files.filter(file => file.endsWith('.html'))
  const linked = new Set(collectHtmlArtifactPaths(stage, { mainFiles }).paths)
  const unused = []
  for (const file of files) {
    if (linked.has(file)) continue
    if (/^static\/decks\/[\w-]+_files\/figure-revealjs\/[^/]+\.svg$/.test(file)) {
      unused.push(file)
      continue
    }
    // The data and metadata are fetched dynamically beside live-runtime.js.
    // Keep shared runtimes even if the HTML never names either file.
    const match = file.match(/^static\/book\/(?:_assets\/[\w-]+\/site_libs|decks\/([\w-]+)_files\/libs)\/quarto-contrib\/live-runtime\/([\w.-]+(?:\.data\.gz|\.js\.metadata))$/)
    if (!match) continue
    if (match[1]) {
      const page = 'static/book/decks/' + match[1] + '.html'
      if (!linked.has(page)) continue
      const html = read(join(stage, page))
      if (/<script\b[^>]*\btype=["']webr-/i.test(html)) continue
      const modules = [...html.matchAll(/<script type="ojs-module-contents">([^<]*)<\/script>/g)]
      if (!modules.length || modules.some(m => Buffer.from(m[1], 'base64').toString() !== '{"contents":[]}')) continue
    } else if (linked.has(posix.join(posix.dirname(file), 'live-runtime.js'))) continue
    const shared = join(stage, 'static/book/site_libs/quarto-contrib/live-runtime', match[2])
    if (existsSync(shared) && readFileSync(join(stage, file)).equals(readFileSync(shared))) unused.push(file)
  }
  return unused
}

function trimIssuedBook(stage, plan, destination) {
  const book = join(stage, 'static/book')
  // Resolve app routes before tracing links, just as the reader does when
  // decorating the pages below. Its redirects are not in the new tree yet.
  for (const file of ['index.html', ...plan.pages.map(page => 'book/' + page)]) {
    const path = join(stage, 'static', file)
    const html = read(path)
    const bookHtml = file.startsWith('book/') ? chapterLinks(html, file.slice(5), plan.pages) : html
    const linked = staticDocumentLinks(bookHtml, file, join(stage, 'static'), destination)
    if (linked !== html) writeFileSync(path, linked)
  }
  const { paths } = bookLinks(stage, plan)
  const issued = git(stage, 'ls-tree', '-rz', '--name-only', 'HEAD', '--', 'static/book').split('\0')
  const omitted = omittedBookFiles(plan, issued, paths)
  for (const file of omitted) {
    remove(join(stage, file))
    if (file.endsWith('.html')) {
      remove(join(stage, file.replace(/^static\//, 'app/')))
      const support = file.slice(0, -5) + '_files/'
      if (!paths.some(path => path.startsWith(support))) remove(join(stage, support))
    }
    console.log('Omitted from book: ' + file)
  }
  const kept = file => !omitted.includes('static/book/' + file)
  for (const name of BOOK_MANIFEST_FILES) {
    const path = join(book, name)
    if (!existsSync(path)) continue
    const manifest = JSON.parse(read(path))
    manifest.pages = manifest.pages.filter(page => kept(page.file))
    writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
  }
}

export function previewRedirect(root, destination) {
  const canonical = new URL('/static/', destination).href
  if (!root.includes('href="' + canonical + '"') || !root.includes('location.replace("/static/")')
      || !root.includes('url=/static/') || !root.includes('href="/static/"')) {
    throw new Error('Unexpected redirect in the issued root')
  }
  return root.replace(canonical, new URL('static/', destination).href)
    .replaceAll('"/static/"', '"./static/"').replace('url=/static/', 'url=./static/')
}

async function assemble(stage, course, result, plan, settings, issued = false, pair = false) {
  const { declaredEntriesOfRevision } = await import('../server/lib/build-quarto-project.mjs')
  const { patchPublishedShellForDestination, publicationDestinationConfig, refreshPublishedSiteReader } = await import('../server/lib/publish-copy.mjs')
  const helper = (name, ...args) => run('python3', '-B', join(course, 'bin', name + '.py'), ...args)
  const strip = (...args) => helper('strip-discussion', ...args)
  const target = join(stage, 'static'), book = join(target, 'book')
  const generated = join(result, 'book')
  // Both modes accept multiple paths. Only decks and their reading views
  // need the additional speaker-note pass.
  for (const notes of [false, true]) {
    const paths = plan.pages.filter(page => /^(?:readers\/)?decks\//.test(page) === notes)
      .map(page => join(generated, page))
    if (!paths.length) continue
    strip('--strip', ...paths, ...(notes ? ['--strip-notes'] : []))
    strip('--check', ...paths, ...(notes ? ['--check-notes'] : []))
  }
  for (const page of plan.pages) {
    const reader = page.startsWith('readers/')
    placeMissingImages(reader ? join(generated, 'readers') : generated, page.replace(/^readers\//, ''), course, course)
    const files = page.replace(/\.html$/, '_files')
    remove(join(book, files))
    if (page.startsWith('homework/') && existsSync(join(generated, files))) {
      copyHomeworkCompanions(generated, page, join(generated, files), join(book, files))
      remove(join(generated, files))
    }
  }
  cpSync(result, target, { recursive: true })
  let destination
  if (issued) {
    // The issued shell and root redirect stay byte-identical. Resolve
    // absolute book links on the same host as the project-site preview.
    const config = await publicationDestinationConfig(settings.destinationConfig)
    destination = new URL('/', config.publicationUrl)
  } else if (settings.destinationConfig) {
    const config = await patchPublishedShellForDestination({ staging: stage, configDir: settings.destinationConfig })
    if (config.publicationUrl) destination = new URL(config.publicationUrl)
    const root = join(stage, 'index.html')
    writeFileSync(root, pair ? previewRedirect(read(root), destination) : ROOT_REDIRECT)
    // A root-relative app link would leave a project site for the host's
    // main site. The reader generates the local app/index.html redirect.
    const landing = join(target, 'index.html')
    writeFileSync(landing, read(landing).replace(/(<a\b[^>]*?\bhref=)(["'])\/app\/?\2/gi, '$1$2../app/index.html$2'))
    console.log('Prepared reader and landing page for ' + config.publicationUrl)
  }
  const add = () => git(stage, 'add', '-A')
  add()
  strip('--strip-site', stage)
  if (Array.isArray(settings.chapters)) trimIssuedBook(stage, plan, destination)
  add()
  const decorateFiles = ['static/index.html', ...plan.outputs.map(row => 'static/book/' + row.file)]
  await refreshPublishedSiteReader(stage, { decorateFiles, bookEntries: declaredEntriesOfRevision(course) })
  strip('--strip-site', stage)
  add()
  if (pair) {
    for (const file of unusedDeckFiles(stage)) {
      remove(join(stage, file))
      console.log('Omitted unused deck file: ' + file)
    }
    add()
  }
  helper('check-deck-export', ...plan.pages.filter(page => page.startsWith('decks/')).map(page => join(book, page)))
  helper('check-homework-downloads', stage, ...plan.outputs.map(row => row.file.slice(0, -5)))
  strip('--check-site', stage)
  const tree = checkPublication(stage, 'inventory', course, decorateFiles)
  const { paths, missing } = bookLinks(stage, plan)
  if (missing.length) throw new Error('Missing local book targets:\n' + missing.join('\n'))
  console.log('Verified ' + paths.length + ' local files reachable from the book and landing page')
  return tree
}

async function main(args) {
  const pair = args.length === 4 && args[3] === '--pair'
  if (pair) args.pop()
  const reuse = pair && args[1] === '--reuse' && /^[0-9a-f]{64}$/.test(args[2]) ? args[2] : null
  const allocation = args[1] === '--job' && args.length === 3 && /^[1-9]\d*$/.test(args[2]) ? args[2] : null
  if (!/^[a-f0-9]{7,40}$/.test(args[0] || '')
      || !(args.length === 1 || (args.length === 2 && args[1] === '--plan') || allocation || reuse)) {
    throw new Error('Usage: node bin/class-check-book.mjs <course-commit> [--plan | --job <allocation> [--pair] | --reuse <sha256> --pair]')
  }
  process.umask(0o077)
  process.env.COPYFILE_DISABLE = '1'
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'].some(key => process.env[key])) {
    throw new Error('An inherited Git directory or index would redirect private staging')
  }
  const path = process.env.CLASS_PUBLISH_CONFIG || join(process.env.TLDA_CONFIG_DIR || join(homedir(), '.config/tlda'), 'class-publish.json')
  const settings = JSON.parse(read(path)).rehearsal
  if (pair && !settings?.destinationConfig) throw new Error('Missing preview destination for the paired check')
  if (!settings?.course || !settings.issued || !settings.nodeDir || !settings.rRoot || !settings.appDir) {
    throw new Error('Missing rehearsal settings in ' + path + ' (course, issued, nodeDir, rRoot, appDir)')
  }
  const repo = realpathSync(settings.course), site = realpathSync(settings.issued)
  const commit = git(repo, 'rev-parse', '--verify', args[0] + '^{commit}')
  const base = git(site, 'rev-parse', '--verify', 'HEAD^{commit}')
  if (!git(site, 'show', base + ':.github/workflows/pages.yml').includes('STUDENT_SHA256')) {
    throw new Error('The issued site lacks a student-file pin')
  }
  const parent = realpathSync(dirname(path))
  if ([repo, site].some(root => parent === root || parent.startsWith(root + '/'))) {
    throw new Error('Private configuration must be outside the course and the issued site')
  }
  const work = mkdtempSync(join(parent, 'book-'))
  const course = join(work, 'course'), stage = join(work, 'site')
  try {
    const plan = await bookPlan(course, snapshot(repo, commit, course), settings.chapters)
    console.log('Course ' + commit + ', issued site ' + base)
    console.log(plan.pages.length + ' book pages including ' + plan.outputs.filter(row => row.reader).length
      + ' reader pairs, ' + plan.handouts.length + ' handout ZIPs and the landing page')
    if (args[1] === '--plan') {
      console.log([...new Set([...plan.pages, ...plan.handouts, ...plan.assets])].join('\n'))
      return
    }
    if (Array.isArray(settings.chapters)) {
      const retired = plan.outputs.filter(row => row.source.startsWith('chapters/')
        && !settings.chapters.includes(row.source))
      if (retired.length) throw new Error('Schedule still selects unlisted chapters ' + retired.map(row => row.source).join(', '))
    }
    if (!existsSync(join(course, 'bin/check-deck-pages.py'))) {
      throw new Error('Course ' + commit + ' lacks bin/check-deck-pages.py. No render started.')
    }
    writeFileSync(join(work, 'plan.json'), JSON.stringify(plan))
    const archive = pair ? await pairedRender(work, commit, settings, allocation, reuse)
      : render(work, commit, settings, allocation)
    process.env.TLDA_POSITRON_UPLOAD_JS = join(bin, '../extensions/tlda-classroom-positron/src/classroom-upload.js')
    for (const issued of pair ? [false, true] : [false]) {
      const result = extract(work, archive)
      checkFreshOutputs(result, plan)
      prepareSite(stage, site, base)
      const tree = await assemble(stage, course, result, plan, settings, issued, pair)
      const label = pair ? (issued ? 'live-' : 'test-') : ''
      const out = mkdtempSync(join(parent, 'checked-' + commit.slice(0, 9) + '-' + label))
      const target = join(out, pair ? 'site' : 'student')
      // The independent packager reads the exact staged tree by object ID.
      // Never add a remote, commit or publish from this private checkout.
      if (!pair) {
        remove(join(stage, '.git'))
        renameSync(join(stage, '.github/workflows/pages.yml'), join(out, 'pages.yml'))
        remove(join(stage, '.github'))
      }
      renameSync(stage, target)
      remove(result)
      console.log('Private check passed for tree ' + tree + '. Checked output at ' + target + '. Nothing published.')
    }
  } finally {
    remove(work)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error('Private book check stopped. ' + error.message)
    process.exitCode = 1
  })
}
