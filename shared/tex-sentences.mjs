/**
 * A TeX file cut into its sentences, for asking whether a sentence in one
 * version of a paper is word for word a sentence in another.
 *
 * Two sentences read the same when their tokens do. Comments, line breaks and
 * spacing are not tokens, so re-wrapping a paragraph changes nothing; every
 * word, number, sign and command is one, so changing any of them does.
 *
 * Where it is unclear whether a sentence ends, it doesn't: a piece that is too
 * long only loses approval too easily, while a fragment could keep approval
 * after the rest of its sentence changed.
 *
 * A displayed equation in the middle of a sentence is a piece of its own, and
 * reads the same when all of it does. The words around it are still one
 * sentence with it: each piece of them has the whole sentence, equation and
 * all, in its key, so a change anywhere in it is a change to all of them.
 */

const MATH = new Set(['equation', 'align', 'alignat', 'flalign', 'gather', 'multline', 'eqnarray', 'displaymath', 'math', 'dmath'])
/** Environments that are one piece whatever is in them. */
const WHOLE = new Set([...MATH, 'tabular', 'tabularx', 'tabulary', 'longtable', 'array', 'tikzpicture', 'algorithmic', 'thebibliography', 'cases', 'split', 'aligned'])
const RAW = new Set(['verbatim', 'Verbatim', 'lstlisting', 'minted', 'alltt', 'filecontents'])
const LISTS = new Set(['itemize', 'enumerate', 'description', 'enumerate*', 'itemize*', 'compactitem', 'compactenum'])
const HEADINGS = new Set(['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'title', 'author', 'date'])
const FLOATS = new Set(['figure', 'table', 'wrapfigure', 'wraptable', 'subfigure', 'subtable', 'algorithm'])
/** Commands that print a file; what the file holds is part of what they say. */
export const FILE_COMMANDS = new Set(['includegraphics', 'includesvg', 'includepdf', 'lstinputlisting', 'verbatiminput'])
const RAW_ARGUMENT = new Set(['url', 'path', 'nolinkurl', 'href'])
const REFERENCE = /^\\(?:[cC]?ref|eqref|autoref|pageref|nameref|(?:[A-Za-z]*[cC]ite[A-Za-z]*))$/
const ABBREVIATION = /^(?:al|etc|cf|vs|eg|ie|resp|approx|fig|figs|eq|eqs|eqn|eqns|sec|secs|thm|thms|lem|prop|props|cor|def|defs|assump|app|ch|chap|vol|no|nos|pp|pg|ed|eds|ref|refs|dr|mr|mrs|ms|prof|st|jr|sr|dept|univ|inc|ltd|co|viz|wrt|incl|excl|max|min|tab|ex|rem|alg|cond|conds|ass|iid|wlog|ca|est|dist|var|cov|ibid|supp|suppl)$/i
const DEFINERS = new Set(['newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand', 'DeclareMathOperator', 'def', 'gdef', 'edef', 'xdef', 'let', 'newenvironment', 'renewenvironment', 'newtheorem', 'NewDocumentCommand', 'RenewDocumentCommand', 'ProvideDocumentCommand', 'DeclareDocumentCommand', 'NewDocumentEnvironment', 'DeclarePairedDelimiter', 'DeclarePairedDelimiterX', 'DeclarePairedDelimiterXPP', 'newif', 'newtcolorbox', 'newsavebox'])
/** Conditionals of TeX itself and its packages that take no \fi of their own in the source. */
const NOT_CONDITIONAL = new Set(['\\ifthenelse', '\\iff', '\\ifx@'])

/** Whether a token starts a displayed equation, or ends one. */
const [opensDisplay, closesDisplay] = [['begin', '\\['], ['end', '\\]']].map(([edge, bracket]) => {
  const edges = new Set([bracket, ...[...MATH].filter(name => name !== 'math').flatMap(name => [`\\${edge}{${name}}`, `\\${edge}{${name}*}`])])
  return t => t === '$$' || (t[0] === '\\' && edges.has(t))
})

const isWord = token => /^[\p{L}\p{N}]/u.test(token)
const isCommand = token => token.length > 1 && token[0] === '\\' && /[A-Za-z@]/.test(token[1])
const plain = name => name.replace(/\*$/, '')

/** Tokens of TeX source, with where each is in it. `space` is whether white space comes before; `par`, whether a blank line does. */
export function texTokens(text) {
  const tokens = []
  let i = 0, space = false, par = false, glued = false, comment = false, formula = null
  const push = (t, from, to, raw = false) => { tokens.push({ t, from, to, space: space || comment, par, ...(raw && { raw }) }); space = par = glued = comment = false }
  /** The end of the group that opens at `at`, or the end of the text. */
  const closing = at => {
    let depth = 0
    for (let j = at; j < text.length; j++) {
      if (text[j] === '\\') { j++; continue }
      if (text[j] === '{') depth++
      else if (text[j] === '}' && --depth === 0) return j + 1
    }
    return text.length
  }
  while (i < text.length) {
    const c = text[i]
    if (c === '%') {
      // TeX drops the rest of the line, its end, and the next line's indent.
      const end = text.indexOf('\n', i)
      if (end < 0) break
      const before = tokens.at(-1)
      glued = glued || (!space && !par && before?.to === i)
      comment = true
      i = end + 1
      while (text[i] === ' ' || text[i] === '\t') i++
      if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] === '\n')) { par = space = true; glued = false }
      continue
    }
    // One space between two words, which is most of them.
    if (c === ' ' && text[i + 1] > ' ' && text[i + 1] !== '~') { space = true; glued = false; i++; continue }
    if (/\s/.test(c) || c === '~') {
      const run = /^[\s~]+/.exec(text.slice(i, i + 4096))[0]
      if ((run.match(/\n/g) ?? []).length > 1) par = true
      space = true; glued = false
      i += run.length
      continue
    }
    if (c === '\\') {
      const name = /^\\(?:[A-Za-z@]+\*?|[\s\S]?)/.exec(text.slice(i, i + 200))[0]
      const end = i + name.length
      if (/^\\verb\*?$/.test(name)) {
        const close = text.indexOf(text[end], end + 1)
        const to = close < 0 ? text.length : close + 1
        push(text.slice(i, to), i, to, true); i = to
        continue
      }
      if (name === '\\begin' || name === '\\end') {
        const argument = /^\s*\{([^{}]*)\}/.exec(text.slice(end, end + 200))
        if (argument) {
          const environment = argument[1].trim(), to = end + argument[0].length
          if (name === '\\end' && environment === 'document') return tokens
          if (name === '\\begin' && (RAW.has(plain(environment)) || environment === 'comment')) {
            const stop = text.indexOf(`\\end{${environment}}`, to)
            const last = stop < 0 ? text.length : stop + environment.length + 6
            if (environment === 'comment') { space = true; i = last } else { push(text.slice(i, last), i, last, true); i = last }
            continue
          }
          push(`${name}{${environment}}`, i, to); i = to
          continue
        }
      }
      if (name === '\\iffalse') {
        let depth = 0, at = i
        for (const match of text.slice(i).matchAll(/\\(?:if[A-Za-z@]*|else|fi)(?![A-Za-z@])/g)) {
          at = i + match.index + match[0].length
          if (match[0] === '\\fi') { if (--depth === 0) break }
          else if (match[0] === '\\else') { if (depth === 1) break }
          else if (!NOT_CONDITIONAL.has(match[0])) depth++
        }
        // What follows its \else is printed; the \fi that then closes it is left as a token.
        i = depth > 1 || at === i ? text.length : at
        space = true
        continue
      }
      push(name, i, end); i = end
      if (RAW_ARGUMENT.has(name.slice(1)) && text[i] === '{') { const to = closing(i); push(text.slice(i, to), i, to, true); i = to }
      continue
    }
    if (c === '$') {
      const mark = text[i + 1] === '$' && formula !== '$' ? '$$' : '$'
      formula = formula ? null : mark
      push(mark, i, i + mark.length); i += mark.length
      continue
    }
    const run = /^(?:[\p{L}\p{N}]+|-+|`+|'+)/u.exec(text.slice(i, i + 1000))?.[0] ?? String.fromCodePoint(text.codePointAt(i))
    const before = tokens.at(-1)
    if (glued && before && isWord(before.t) && isWord(run)) { before.t += run; before.to = i + run.length; glued = comment = false } else push(run, i, i + run.length)
    i += run.length
  }
  return tokens
}

/** The tokens of the group or bracket opening at `at`: the index just past it. */
function pastGroup(tokens, at) {
  const open = tokens[at]?.t, close = open === '{' ? '}' : open === '[' ? ']' : null
  if (!close) return at + 1
  let braces = 0
  for (let j = at; j < tokens.length; j++) {
    const { t } = tokens[j]
    if (t === '{') braces++
    else if (t === '}') braces--
    if (t === close && braces === 0) return j + 1
  }
  return tokens.length
}

/** What the definition starting at `at` defines, and the index just past it. */
function definition(tokens, at) {
  const kind = plain(tokens[at].t.slice(1))
  let j = at + 1, name
  if (tokens[j]?.t === '{') {
    const end = pastGroup(tokens, j)
    name = tokens.slice(j + 1, end - 1).map(({ t }) => t).join('')
    j = end
  } else name = tokens[j++]?.t
  if (!name) return null
  if (kind === 'newif') return { name, to: j }
  if (kind === 'let') { if (tokens[j]?.t === '=') j++; return { name, to: j + 1 } }
  if (/def$/.test(kind)) while (j < tokens.length && tokens[j].t !== '{') j++
  const groups = /environment$/i.test(kind) ? (/^(?:New|Renew)Document/.test(kind) ? 3 : 2) : /^NewDocument|^RenewDocument|^ProvideDocument|^DeclareDocument|^DeclarePairedDelimiter$/.test(kind) ? 2 : kind === 'DeclarePairedDelimiterX' ? 3 : kind === 'DeclarePairedDelimiterXPP' ? 5 : 1
  for (let n = 0; n < groups; n++) {
    while (tokens[j]?.t === '[') j = pastGroup(tokens, j)
    if (tokens[j]?.t === '{' || n === 0) j = pastGroup(tokens, j)
  }
  if (kind === 'newtheorem' && tokens[j]?.t === '[') j = pastGroup(tokens, j)
  const environment = /environment$/i.test(kind) || kind === 'newtheorem' || kind === 'newtcolorbox'
  return { name: environment ? `{${name}}` : name, to: j }
}

const isConditional = t => /^\\(?:if|(?:else|fi)$)/.test(t) && !NOT_CONDITIONAL.has(t)

/**
 * The tokens of one sentence, with each display in it apart from the words
 * before and after it. It stays whole where a display could print otherwise
 * than it reads: in the argument of a command, or beside a conditional or a
 * definition, which are the sentence's and not the display's.
 */
function displaysApart(own) {
  if (own.some(({ t, raw }) => !raw && isCommand(t) && (isConditional(t) || DEFINERS.has(plain(t.slice(1)))))) return [{ own }]
  const pieces = [], groups = []
  let from = 0, inside = false
  own.forEach(({ t, raw }, n) => {
    if (raw) return
    if (inside) {
      if (!closesDisplay(t)) return
      pieces.push({ own: own.slice(from, n + 1), display: true })
      from = n + 1; inside = false
      // The end of a group around it is no word of either, and is often on its last line.
      while (own[from]?.t === '}' && groups.length) from++
    } else if (opensDisplay(t) && !groups.includes('argument')) {
      if (n > from) pieces.push({ own: own.slice(from, n) })
      from = n; inside = true
    } else if (t === '{') groups.push(n && (isCommand(own[n - 1].t) || /^[}\]]$/.test(own[n - 1].t)) ? 'argument' : 'group')
    else if (t === '}') groups.pop()
  })
  if (inside) return [{ own }]
  if (from < own.length) pieces.push({ own: own.slice(from) })
  return pieces
}

/** The commands some tokens use, and the files those print. */
function usedBy(own, text) {
  const uses = new Set(), files = []
  own.forEach(({ t, raw }, n) => {
    if (raw || !isCommand(t)) return
    uses.add(t)
    const environment = /^\\(?:begin|end)\{(.*)\}$/.exec(t)?.[1]
    if (environment) uses.add(`{${environment}}`)
    if (FILE_COMMANDS.has(plain(t.slice(1)))) {
      let j = n + 1
      while (own[j]?.t === '[') j = pastGroup(own, j)
      const to = own[j]?.t === '{' ? pastGroup(own, j) : j
      files.push(to > j + 1 ? text.slice(own[j].to, own[to - 1].from).trim() : '')
    }
  })
  return { uses, files }
}

/**
 * The sentences of a file, in order, with what it defines and which files it
 * reads. A sentence is `{ key, from, to, tokens, uses, files, inside }`: `key`
 * is what it says, `uses` the commands in it, `files` those it prints, and
 * `inside` the conditionals around it. One with a display in it comes as
 * several: each display, which says so as `display`, and the words before,
 * between and after them. Those have `own`, what they say by themselves, which
 * is `telling` from three words up. All but the first have `joins`.
 */
export function texSentences(text) {
  const tokens = texTokens(text)
  const sentences = [], definitions = [], reads = []
  let start = 0, conditions = []
  // One entry per open group, environment or formula. `splits` is whether a sentence can end in it.
  const open = [{ splits: true }]
  let lists = 0, floats = 0, heading = null, afterCommand = null, definedTo = 0
  let n = 0
  const defining = () => n < definedTo
  // Whether the sentence so far has a display in it, and the token that ended the last one.
  let displays = false, displayed = -1
  const cut = end => {
    if (end <= start) return
    const whole = tokens.slice(start, end), pieces = displays ? displaysApart(whole) : [{ own: whole }]
    displays = false
    const says = own => own.map(({ t }) => t).join('\u001f')
    const all = usedBy(whole, text), key = says(whole)
    pieces.forEach(({ own, display }, piece) => {
      const its = pieces.length === 1 ? { key, ...all } : display ? { key: says(own), ...usedBy(own, text) } : { key: `${key}\u001e${piece}`, ...all, own: says(own), telling: own.filter(({ t }) => isWord(t)).length > 2 }
      sentences.push({ from: own[0].from, to: own.at(-1).to, tokens: own, ...its, ...(display && { display }), ...(piece > 0 && { joins: true }), inside: [...conditions] })
    })
    start = end
  }
  /** A conditional between sentences belongs to none of them; it is in their `inside`. */
  const drop = () => { if (splits()) start = n + 1 }
  const splits = () => open.at(-1).splits && !defining()
  /** Whether the sentence so far, up to token `end`, has come to its end. */
  const ended = end => {
    let j = end - 1
    while (j >= start && (/^(?:[)\]}"]|\$\$?|'+|\\[\])]|\\end\{.*\}|\\(?:nonumber|notag|qed|qedhere))$/.test(tokens[j].t))) j--
    // A label after the full stop of a formula prints nothing.
    if (tokens[j]?.t === undefined || !/^[.?!]$/.test(tokens[j].t)) {
      for (let k = Math.max(start, end - 14); k < end; k++) if (tokens[k].t === '\\label' && pastGroup(tokens, k + 1) >= j && k > start) return ended(k)
      return false
    }
    const before = tokens[j - 1]
    if (!before || before.t === '.' || /^\\(?:right|left|[bB]ig[lrg]*)$/.test(before.t)) return false
    if (tokens[j].t === '.' && isWord(before.t) && !tokens[j].space && (/^\p{L}$/u.test(before.t) || ABBREVIATION.test(before.t))) return false
    return true
  }
  /**
   * Whether a new sentence starts at `at`, right after a display that has no
   * full stop. After a blank line it does. Without one it does at a capital, if
   * the display ends in no punctuation at all: "for all $n$ with \[…,\] Theorem
   * 2 holds" goes on. A name can still be taken for a beginning. That makes two
   * pieces of one sentence, and each has to be word for word what was approved,
   * so nothing changed is ever green. All it costs is that one half can stay
   * green beside the other, which isn't.
   */
  const startsAfterDisplay = (at, par) => {
    if (par) return !/^\\(?:label$|end\{)/.test(tokens[at].t)
    if (!/^\p{Lu}/u.test(tokens[at].t)) return false
    let j = at - 1
    for (;;) {
      while (j > start && /^(?:[)\]}]|\$\$|\\\]|\\\\|\\end\{.*\}|\\(?:nonumber|notag|qedhere))$/.test(tokens[j].t)) j--
      let label = j
      while (label > start && tokens[label].t !== '\\label' && j - label < 14) label--
      if (tokens[label].t !== '\\label' || pastGroup(tokens, label + 1) <= j) break
      j = label - 1
    }
    return !/^[.,;:?!]$/.test(tokens[j].t)
  }
  const nothingYet = at => at <= start
  const mustBreak = at => {
    const last = tokens[at - 1]?.t
    return nothingYet(at) || ended(at) || (!lists && !/^[,:;]$/.test(last ?? '') && !/^\\(?:\]|end\{.*\})$/.test(last ?? ''))
  }

  for (; n < tokens.length; n++) {
    const { t, raw, space, par } = tokens[n]
    if (raw) { afterCommand = null; continue }
    if (n > start && splits()) {
      if (heading === null && ((par && mustBreak(n)) || (displayed === n - 1 && startsAfterDisplay(n, par)))) cut(n)
      else if (space && ended(n) && (/^\p{Lu}/u.test(t) || /^[$`([\\]/.test(t)) && !REFERENCE.test(plain(t))) cut(n)
    }
    if (isCommand(t)) {
      const name = plain(t.slice(1))
      const environment = /^\\(begin|end)\{(.*)\}$/.exec(t)
      if (environment) {
        const base = plain(environment[2])
        if (opensDisplay(t)) displays = true
        if (closesDisplay(t)) displayed = n
        if (environment[1] === 'begin') {
          if (splits() && !WHOLE.has(base)) { if (LISTS.has(environment[2]) ? ended(n) : true) cut(n) }
          open.push({ environment: base, splits: splits() && !WHOLE.has(base) })
          if (LISTS.has(environment[2])) lists++
          if (FLOATS.has(base)) floats++
          if (base === 'document') cut(n + 1)
        } else {
          const at = open.findLastIndex(entry => entry.environment === base)
          if (at > 0) open.length = at
          if (LISTS.has(environment[2])) lists--
          if (FLOATS.has(base)) floats--
          if (splits() && !WHOLE.has(base) && (!LISTS.has(environment[2]) || ended(n))) cut(n + 1)
        }
        afterCommand = null
        continue
      }
      if (/^\\if/.test(t) && !NOT_CONDITIONAL.has(t) && !defining()) { if (splits()) cut(n); conditions = [...conditions, t]; drop() }
      else if (t === '\\else' && conditions.length && !defining()) { if (splits()) cut(n); conditions = [...conditions.slice(0, -1), `${conditions.at(-1)}~else`]; drop() }
      else if (t === '\\fi' && conditions.length && !defining()) { if (splits()) cut(n); conditions = conditions.slice(0, -1); drop() }
      const flag = /^\\(.+)(true|false)$/.exec(t)
      if (flag && !defining()) definitions.push({ name: `\\if${flag[1]}`, says: t, flag: flag[2] === 'true', at: tokens[n].from, inside: conditions })
      if (DEFINERS.has(name) && !defining()) {
        const made = definition(tokens, n)
        if (made) {
          definitions.push({ name: made.name, says: tokens.slice(n, made.to).map(token => token.t).join('\u001f'), uses: tokens.slice(n + 1, made.to).filter(token => !token.raw && isCommand(token.t)).map(token => token.t), ...(name === 'newif' && { flag: false }), at: tokens[n].from, inside: conditions })
          definedTo = made.to
        }
      }
      if (['input', 'include', 'subfile'].includes(name)) {
        const to = tokens[n + 1]?.t === '{' ? pastGroup(tokens, n + 1) : 0
        const file = to ? text.slice(tokens[n + 1].to, tokens[to - 1].from).trim() : /^\s*([^\s{}\\%]+)/.exec(text.slice(tokens[n].to))?.[1]
        if (file) reads.push({ file, at: tokens[n].from, inside: conditions })
        if (splits() && to) { cut(n); n = to - 1; cut(to); afterCommand = null; continue }
      }
      if (['usepackage', 'RequirePackage', 'documentclass', 'LoadClass'].includes(name)) {
        let j = n + 1
        while (tokens[j]?.t === '[') j = pastGroup(tokens, j)
        if (tokens[j]?.t === '{') for (const file of text.slice(tokens[j].to, tokens[pastGroup(tokens, j) - 1].from).split(',')) reads.push({ file: file.trim(), code: true, at: tokens[n].from, inside: conditions })
      }
      if (splits() && floats && FILE_COMMANDS.has(name)) {
        cut(n)
        let j = n + 1
        while (tokens[j]?.t === '[') j = pastGroup(tokens, j)
        if (tokens[j]?.t === '{') j = pastGroup(tokens, j)
        n = j - 1; cut(j); afterCommand = null
        continue
      }
      if (splits()) {
        if (HEADINGS.has(name) || name === 'caption' || name === 'captionof') cut(n)
        else if (name === 'item' && ended(n)) cut(n)
        else if (name === 'par' && mustBreak(n)) cut(n)
      }
      afterCommand = name
    } else if (t === '[' && afterCommand && tokens[n - 1]?.t !== ']') {
      // An optional argument of the command before it.
      n = pastGroup(tokens, n) - 1
    } else if (t === '{') {
      const caption = afterCommand === 'caption' || afterCommand === 'captionof'
      if (HEADINGS.has(afterCommand)) heading = open.length
      open.push({ group: true, caption, splits: splits() && caption })
      afterCommand = null
    } else if (t === '}') {
      const at = open.findLastIndex(entry => entry.group)
      const closed = open[at]
      if (at > 0) open.length = at
      if (heading !== null && open.length <= heading) { heading = null; if (splits()) cut(n + 1) }
      else if (closed?.caption && splits()) cut(n + 1)
      afterCommand = null
    } else {
      if (opensDisplay(t)) displays = true
      if (closesDisplay(t)) displayed = n
      if (t === '$' || t === '$$' || t === '\\[' || t === '\\]' || t === '\\(' || t === '\\)') {
        if (open.at(-1).formula) open.pop()
        else if (t !== '\\]' && t !== '\\)') open.push({ formula: true, splits: false })
      }
      afterCommand = null
    }
  }
  cut(tokens.length)
  return { sentences, definitions, reads }
}
