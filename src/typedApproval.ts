/**
 * What a person types into the paper is approved by them, once it is saved.
 *
 * The editor keeps a log of the changes since a saved version, each with
 * whether this person typed it here. When a later version is saved with exactly
 * the text the log arrives at, a sentence of it they had a hand in is theirs
 * if all of it is: every word typed by them or already approved, by them or
 * somebody else. Text that was
 * pasted, came from somebody else or replaced an unapproved word never counts,
 * and when the saved text isn't what the log says, nothing does.
 */
import { Transaction, type ChangeSet, type Text } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { SentenceState } from './historyStore'

type Range = [from: number, to: number]
export type Step = { mine: boolean; edits: Array<{ from: number; to: number; insert: number }> }

/** What is left of approved text after `steps`, and where this person changed something. */
export function followTyping(approved: Range[], steps: Step[], gone: number[] = []): { own: Range[]; cuts: number[]; touched: Range[] } {
  let own = joined(approved), cuts = [...gone], touched: Range[] = []
  for (const { mine, edits } of steps) {
    // Last first, so that earlier edits' places still hold.
    for (const { from, to, insert } of [...edits].sort((a, b) => b.from - a.from)) {
      const grown = insert - (to - from)
      const place = (at: number, after: boolean) => at < from || (at === from && !after) ? at : at >= to && (at > from || after) ? at + grown : after ? from + insert : from
      const next: Range[] = []
      for (const [a, b] of own) {
        if (b <= from) next.push([a, b])
        else if (a >= to) next.push([a + grown, b + grown])
        else {
          if (a < from) next.push([a, from])
          if (b > to) next.push([from + insert, b + grown])
        }
      }
      if (mine && insert) next.push([from, from + insert])
      cuts = cuts.filter(at => at <= from || at >= to).map(at => at >= to && at > from ? at + grown : at)
      if (!mine && !insert) cuts.push(from)
      touched = touched.map(([a, b]) => [place(a, false), place(b, true)] as Range).filter(([a, b]) => b >= a)
      if (mine) touched.push([from, from + insert])
      own = joined(next)
    }
  }
  return { own, cuts, touched }
}

function joined(ranges: Range[]): Range[] {
  const out: Range[] = []
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1)
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else if (to > from) out.push([from, to])
  }
  return out
}

export type Known = { text: string; sentences: SentenceState[] }

/** An equation and the words around it are approved apart, and written as the one sentence they are, which is approved if all of it is. */
export function wholeSentences(sentences: SentenceState[]): Array<[from: number, to: number, approved: boolean]> {
  const all: Array<[number, number, boolean]> = []
  for (const [from, to, approved, , , joins] of sentences) {
    const last = joins && all.at(-1)
    if (last) { last[1] = to; last[2] &&= approved } else all.push([from, to, approved])
  }
  return all
}

/**
 * What to approve in `after`, which is `before` with `steps` done to it: the
 * sentences this person had a hand in, with those they approved on either side,
 * so the ribbon runs on through them unless something else is gone there.
 */
export function approvedAfter(before: Known, after: Known, steps: Step[]): Range[] {
  const follow = (approved: (sentence: SentenceState) => boolean | undefined) =>
    followTyping(before.sentences.filter(approved).map(([a, b]) => [a, b]), steps, before.sentences.filter(([, , , broken]) => broken).map(([from]) => from))
  const followed = follow(([, , own, , theirs]) => own || theirs)
  const all = wholeSentences(after.sentences).map(([a, b]) => [a, b] as Range)
  const theirs = new Set(typedSentences(after.text, all, followed).map(([from]) => from))
  const whole = new Set(typedSentences(after.text, all, { ...follow(([, , own]) => own), touched: [[0, after.text.length]] }).map(([from]) => from))
  const together = (n: number) => !!all[n] && !!all[n - 1] && !followed.cuts.some(at => at >= all[n - 1][1] && at <= all[n][0])
  return all.filter(([from], n) => theirs.has(from) || (whole.has(from) &&
    ((theirs.has(all[n - 1]?.[0]) && together(n)) || (theirs.has(all[n + 1]?.[0]) && together(n + 1)))))
}

/** As much of the text beside a passage as says which place it is. */
const BESIDE = 40

/**
 * What was done to `before` to give `after`, where the passage at `place` was
 * replaced by `put`. Something else may have been saved in the same file first;
 * that isn't this person's. Null where it can't be told which place is which.
 */
export function replacing(before: string, place: { from: number; to: number }, put: string, after: string): Step[] | null {
  const [head, tail] = [before.slice(0, place.from), before.slice(place.to)]
  const found: number[] = []
  for (let at = after.indexOf(put); at >= 0; at = after.indexOf(put, at + 1)) {
    if (after.slice(0, at).endsWith(head.slice(-BESIDE)) && after.slice(at + put.length).startsWith(tail.slice(0, BESIDE))) found.push(at)
  }
  if (found.length !== 1) return null
  const steps: Step[] = [{ mine: true, edits: [{ ...place, insert: put.length }] }]
  // Last first, so that the place of the earlier one still holds.
  for (const [was, is, offset] of [[tail, after.slice(found[0] + put.length), place.from + put.length], [head, after.slice(0, found[0]), 0]] as const) {
    if (was === is) continue
    const least = Math.min(was.length, is.length)
    let from = 0, back = 0
    while (from < least && was[from] === is[from]) from++
    while (back < least - from && was[was.length - 1 - back] === is[is.length - 1 - back]) back++
    steps.push({ mine: false, edits: [{ from: offset + from, to: offset + was.length - back, insert: is.length - back - from }] })
  }
  return steps
}

/** The sentences of the saved text that are wholly this person's or approved, and that they changed or cut beside. */
export function typedSentences(text: string, sentences: Range[], followed: ReturnType<typeof followTyping>): Range[] {
  const blank = (from: number, to: number) => !text.slice(from, to).trim()
  return sentences.filter(([from, to]) => {
    if (!followed.touched.some(([a, b]) => a <= to && b >= from || (b <= from && blank(b, from)) || (a >= to && blank(to, a)))) return false
    if (followed.cuts.some(at => at > from && at < to)) return false
    let at = from
    for (const [a, b] of followed.own) {
      if (b <= at) continue
      if (a >= to) break
      if (a > at && !blank(at, a)) return false
      at = Math.max(at, b)
    }
    return at >= to || blank(at, to)
  })
}

const stepOf = (changes: ChangeSet, mine: boolean): Step => {
  const edits: Step['edits'] = []
  changes.iterChanges((from, to, _fromB, _toB, inserted) => edits.push({ from, to, insert: inserted.length }))
  return { mine, edits }
}

/** Typed at the keyboard or dictated here; not pasted, dropped, completed or taken from a suggestion. Taking words out needs no such care. */
function isTyping(transaction: Transaction): boolean {
  if (/^(?:input\.type|delete|undo|redo)/.test(transaction.annotation(Transaction.userEvent) ?? '')) return true
  let inserts = false
  transaction.changes.iterChanges((_a, _b, _c, _d, inserted) => { if (inserted.length) inserts = true })
  return !inserts
}

type Saved = { revision: string; doc: Text }

/**
 * The editor's side: `extension` keeps the log, and `saved(revision, doc)` is
 * told of a version the server has and of the editor's text now. `read` gives
 * a version's text of this file with its sentences and which are approved;
 * `approve` makes the mark.
 */
export function typedApproval({ isRemote, read, approve }: {
  isRemote: () => boolean
  read: (revision: string) => Promise<Known | null>
  approve: (revision: string, sentences: Range[]) => void
}) {
  let known: Saved | null = null
  let log: Array<{ changes: ChangeSet; mine: boolean }> = []
  let working: Promise<void> = Promise.resolve()

  const extension = EditorView.updateListener.of(update => {
    for (const transaction of update.transactions) if (transaction.docChanged) log.push({ changes: transaction.changes, mine: !isRemote() && isTyping(transaction) })
  })

  const settle = async (revision: string, now: Text) => {
    if (known?.revision === revision) return
    const upTo = log.length
    if (!known || !log.slice(0, upTo).some(({ mine }) => mine)) {
      const base = await read(revision)
      // Only a version whose text is the editor's can be counted from.
      const same = base?.text === now.toString()
      known = same ? { revision, doc: now } : null
      log = same ? log.slice(upTo) : known ? log : []
      return
    }
    const from = known
    const [before, after] = await Promise.all([read(from.revision), read(revision)])
    let doc = from.doc, steps = -1
    if (before && after && before.text === doc.toString()) {
      for (let n = 0; n <= upTo; n++) {
        if (n) doc = log[n - 1].changes.apply(doc)
        if (doc.length === after.text.length && doc.toString() === after.text) steps = n
      }
      if (steps >= 0) doc = log.slice(0, steps).reduce((text, { changes }) => changes.apply(text), from.doc)
    }
    if (steps < 0 || !before || !after) { known = null; log = []; return }
    const chosen = approvedAfter(before, after, log.slice(0, steps).map(({ changes, mine }) => stepOf(changes, mine)))
    known = { revision, doc }
    log = log.slice(steps)
    if (chosen.length) approve(revision, chosen)
  }

  return {
    extension,
    saved(revision: string, now: Text) { working = working.then(() => settle(revision, now)).catch(() => { known = null; log = [] }) },
  }
}
