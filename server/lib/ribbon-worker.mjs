/**
 * Working out what is approved in a version of a paper. It reads whole
 * versions, so it runs on a thread of its own (ribbon.mjs asks), and keeps
 * what it has read and its last answers for as long as they are asked for.
 *
 * A job is `{ what, name, output, targets, roots, commit, repoDir, at, marks, person, others }`:
 * the version asked about, `at` the repository each marked version is in, the
 * marks of everybody who counts, whose answer is wanted (null for everybody's),
 * and who else is to have one of their own.
 */
import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parentPort } from 'node:worker_threads'
import { gunzipSync } from 'node:zlib'
import { keeping, lineCounter, readMarkedVersion, readPaperVersion, runForward, stretches, together } from './approved-text.mjs'
import { saidBefore } from './said-before.mjs'
import { printedRows, readPlaces, rowStates } from './ribbon-rows.mjs'
import { wordInputRelFile } from './word-synctex.mjs'

const git = promisify(execFile)
const refuse = (status, message) => Object.assign(new Error(message), { status })

const pathsOf = (output, texBase) => ['-word.synctex.gz', '.synctex.gz', '-word-map.json'].map(end => join(output, texBase + end))
/** Which files these are, or null when one isn't there. */
const stamp = paths => Promise.all(paths.map(path => stat(path))).then(all => all.map(({ ino, mtimeMs }) => `${ino}:${mtimeMs}`).join(), () => null)
const builtOf = ({ output, targets }) => Promise.all(targets.map(({ texBase }) => stamp(pathsOf(output, texBase))))

const laid = new Map()
/** The printed lines of the build that is published now, or none where it can't be told which text is on them. */
async function rowsOf({ name, output }, { texBase }, version) {
  const paths = pathsOf(output, texBase), built = await stamp(paths)
  if (!built) return []
  const key = `${name}\0${texBase}`, kept = laid.get(key)
  if (kept?.version === version && kept.built === built) return kept.rows
  const [words, plain, map] = await Promise.all(paths.map(path => readFile(path)))
  const [set, seen] = [words, plain].map(data => readPlaces(gunzipSync(data).toString('latin1')))
  let made = []
  // The word index has to be set exactly as the pages are, or its lines are not theirs.
  if (set.baselines.size === seen.baselines.size && [...set.baselines].every(place => seen.baselines.has(place))) {
    const files = new Map([...set.inputs].filter(([, path]) => path.endsWith('.tex')).map(([id, path]) => [id, wordInputRelFile(path)]))
    made = printedRows({ records: set.records, fileOf: id => files.get(id) ?? null, lineMap: JSON.parse(map).lineMap, version }).map(row => ({ ...row, target: texBase }))
  } else console.warn(`[ribbon] ${name}: the word index of ${texBase} is not set like its pages, so nothing on them is shown as approved`)
  laid.set(key, { version, built, rows: made })
  return made
}

/** The paper at the version asked about, and what the marks come to in it for each of its documents. */
async function workOut({ commit, repoDir, roots, at, marks: all, person, others: people }) {
  const paper = await readPaperVersion(repoDir, commit, roots)
  const marks = all.filter(mark => !person || mark.by === person)
  const known = new Map(), missing = []
  for (const version of new Set((people ? all : marks).map(mark => mark.approvedAtCommit))) {
    try { known.set(version, version === commit ? paper.documents : await readMarkedVersion(at[version], version, roots)) } catch (error) { missing.push({ version, error: error.message }) }
  }
  const answersTo = its => paper.documents.map(version => ({ version, answer: runForward(its, version => known.get(version) ?? null, version) }))
  const others = (people ?? []).map(by => { const its = all.filter(mark => mark.by === by); return { by, marks: its, documents: answersTo(its) } })
  return { paper, marks, missing, known, documents: answersTo(marks), others }
}

/** The printed lines of the current build, each person's part of them, and the sentences they are numbered by. */
async function rows(job) {
  const { paper, marks, missing, known, documents, others } = await workOut(job)
  // One list of rows and one of sentences, each document's after the last one's.
  const rows = [], sentences = [], theirs = others.map(({ by }) => ({ by, rows: [] }))
  for (const target of job.targets) {
    const at = documents.findIndex(({ version }) => version.roots[0] === target.mainFile)
    if (at < 0) continue
    const { version, answer } = documents[at], first = sentences.length, printed = await rowsOf(job, target, version)
    for (const row of rowStates(printed, version, answer)) rows.push({ ...row, sentences: row.sentences.map(index => first + index), maybe: row.maybe.map(index => first + index) })
    others.forEach((other, n) => {
      for (const { status, marks: numbers, breakAbove, breakBelow } of rowStates(printed, version, other.documents[at].answer)) {
        theirs[n].rows.push(status === 'approved' ? { marks: numbers.map(number => other.marks[number].id), ...(breakAbove && { breakAbove }), ...(breakBelow && { breakBelow }) } : null)
      }
    })
    for (const { file, from, to } of version.sentences) sentences.push([file, from, to])
  }
  return { version: paper.commit, rows, missing, sentences, marks: marks.map(({ id }) => id), others: theirs, versions: await versionTimes(job.at, [...known.keys()]) }
}

/** When each version was written: a commit that was copied since keeps that date. */
async function versionTimes(at, commits) {
  const versions = {}, wanted = new Map()
  for (const commit of commits) wanted.set(at[commit], [...wanted.get(at[commit]) ?? [], commit])
  for (const [cwd, own] of wanted) {
    const { stdout } = await git('git', ['show', '-s', '--format=%H %at', ...own], { cwd, timeout: 5000 })
    for (const line of stdout.trim().split('\n')) { const [commit, at] = line.split(' '); versions[commit] = Number(at) * 1000 }
  }
  return versions
}

/** One file of a version: its text, and each sentence with whether it is approved, whether something is gone from before it, whether somebody else approved it, and whether it goes on the sentence before it. */
async function sentences(job) {
  const { paper, documents, others } = await workOut(job)
  if (!documents.length || !paper.texts.has(job.file)) return { version: paper.commit, text: null, sentences: [] }
  const { version, answer } = together(documents)
  const theirs = others.map(other => together(other.documents).answer)
  return {
    version: paper.commit, text: paper.texts.get(job.file),
    sentences: (version.byFile.get(job.file) ?? []).map(({ from, to, index, joins }) => [from, to, answer.state[index]?.status === 'approved', answer.breaks.has(index), theirs.some(({ state }) => state[index]?.status === 'approved'), !!joins]),
  }
}

/** The same as plain data: stretches of the source, approved and not, with their words. */
async function report(job) {
  const { paper, marks, missing, documents } = await workOut(job)
  const { name, file, startLine, endLine, document } = job
  const roots = paper.documents.map(version => version.roots[0]).join(', ')
  if (!documents.length) throw refuse(404, `${paper.commit.slice(0, 7)} holds none of ${name}'s documents`)
  const asked = document ? documents.filter(({ version }) => version.roots[0] === document) : documents
  if (!asked.length) throw refuse(404, `${document} is not one of ${name}'s documents at ${paper.commit.slice(0, 7)}: ${roots}`)
  const { version, answer } = together(asked)
  if (file && !version.byFile.has(file)) throw refuse(404, `${file} is not one of the files ${name} prints at ${paper.commit.slice(0, 7)}: ${[...version.byFile.keys()].join(', ')}`)
  const wanted = stretches(version, answer).filter(run => (!file || run.file === file) &&
    (startLine == null || run.endLine >= startLine) && (endLine == null || run.startLine <= endLine))
  return {
    version: paper.commit, files: [...version.byFile.keys()], missing,
    stretches: wanted.map(({ from, to, marks: numbers, ...run }) => ({
      ...run, text: paper.texts.get(run.file).slice(from, to),
      by: [...new Map(numbers.map(number => marks[number]).map(({ by, byName, approvedAtCommit, said, viaName, at }) =>
        [`${by}\0${approvedAtCommit}\0${said ?? ''}`, { by, byName, version: approvedAtCommit, ...(said && { said, via: viaName }), at }])).values()],
    })),
  }
}

/** A version's documents as one, with their text; whichever it has, where it has none of the paper's own. */
async function wholeVersion(repoDir, commit, roots) {
  let { texts, documents } = await readPaperVersion(repoDir, commit, roots)
  if (!documents.length) documents = (await readPaperVersion(repoDir, commit, [...texts].filter(([path, text]) => /\.tex$/i.test(path) && /^[^%\n]*\\documentclass/m.test(text)).map(([path]) => path))).documents
  return documents.length ? together(documents.map(version => ({ version, answer: { state: [], breaks: new Set() } }))).version : null
}

/** For a passage, or a whole file, whether each version `against` has its words, and what it had there that is gone (said-before.mjs). */
async function against(job) {
  const { name, commit, repoDir, roots, file, startLine, endLine = startLine } = job
  const now = await wholeVersion(repoDir, commit, roots)
  if (!now) throw refuse(404, `${commit.slice(0, 7)} holds none of ${name}'s documents`)
  if (!now.byFile.has(file)) throw refuse(404, `${file} is not one of the files ${name} prints at ${commit.slice(0, 7)}: ${[...now.byFile.keys()].join(', ')}`)
  const text = now.texts.get(file), lines = text.split('\n'), line = lineCounter(text)
  if (startLine != null && !(Number.isInteger(startLine) && Number.isInteger(endLine) && startLine >= 1 && endLine >= startLine && endLine <= lines.length)) throw refuse(400, `${file} has lines 1 to ${lines.length} at ${commit.slice(0, 7)}; got ${startLine} to ${endLine}`)
  const start = startLine == null ? 0 : lines.slice(0, startLine - 1).reduce((sum, each) => sum + each.length + 1, 0)
  const end = startLine == null ? Infinity : start + lines.slice(startLine - 1, endLine).join('\n').length
  const versions = []
  for (const { called, commit: then, repoDir: held, error } of job.against) {
    if (error) { versions.push({ called, error }); continue }
    try {
      const old = await wholeVersion(held, then, roots)
      if (!old) throw new Error('It holds no document of the paper')
      const { parts, gone } = saidBefore(now, old, file, start, end)
      versions.push({
        called, version: then, at: (await versionTimes({ [then]: held }, [then]))[then], gone,
        parts: parts.map(({ from, to, ...part }) => ({ ...part, startLine: line(from), endLine: line(to - 1), text: text.slice(from, to).replace(/\s+/g, ' ').trim() })),
      })
    } catch (error) { versions.push({ called, error: error.message }) }
  }
  return { version: commit, file, against: versions }
}

/** What a new `mark` of the paper covers, said as `file` and lines or all of it: where it goes, and how many whole sentences that is. */
async function place(job) {
  const { name, commit, repoDir, roots, startLine, endLine, mark } = job
  const paper = await readPaperVersion(repoDir, commit, roots)
  if (!paper.documents.length) throw refuse(422, `${commit.slice(0, 7)} holds none of ${name}'s documents (${roots.join(', ')})`)
  const files = new Set(paper.documents.flatMap(version => [...version.byFile.keys()]))
  const file = job.file ?? (startLine != null && paper.documents.length === 1 ? paper.documents[0].roots[0] : null)
  if (file && !files.has(file)) throw refuse(404, `${file} is not one of the files the paper prints at ${commit.slice(0, 7)}: ${[...files].join(', ')}`)
  let where = { whole: true, ...(file && { files: [file] }) }
  if (startLine != null) {
    if (!file) throw refuse(400, `Say which file the lines are in: ${[...files].join(', ')}`)
    const text = paper.texts.get(file), lines = text.split('\n'), last = endLine ?? startLine
    if (!Number.isInteger(startLine) || !Number.isInteger(last) || startLine < 1 || last < startLine || last > lines.length) throw refuse(400, `${file} has lines 1 to ${lines.length} at ${commit.slice(0, 7)}; got ${startLine} to ${last}`)
    const from = lines.slice(0, startLine - 1).reduce((sum, line) => sum + line.length + 1, 0)
    where = { spans: [[file, from, from + lines.slice(startLine - 1, last).join('\n').length]] }
  }
  const { version, answer } = together((await workOut({ ...job, marks: [{ ...mark, ...where }] })).documents)
  return { where, sentences: answer.state.filter(Boolean).length, files: [...new Set(version.sentences.filter(({ index }) => answer.state[index]).map(sentence => sentence.file))] }
}

const WORK = { rows, sentences, report, place, against }
// Every browser with the paper open asks the same thing after a build.
const answers = keeping(24)

parentPort.on('message', async ({ id, job }) => {
  try {
    const built = job.what === 'rows' ? await builtOf(job) : null
    parentPort.postMessage({ id, result: await answers(JSON.stringify([job, built]), () => WORK[job.what](job)) })
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, status: error.status } })
  }
})
