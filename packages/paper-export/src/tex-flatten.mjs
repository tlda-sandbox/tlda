// Stage 1 TeX pipeline: read-only `\input`/`\include`/`.bbl` flattening +
// guarded author-macro expansion (`latexpand` + CTAN `de-macro` with pure-JS
// fallbacks) producing `flattened.tex`, `source-map.json`, and `macros.tex`.
//
// Authored files are strictly read-only and never modified.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSystemBinary, sha256Buffer } from './rasterize.mjs';

const TEX_CLOSURE_EXTS = new Set([
  '.tex', '.sty', '.cls', '.bib', '.bbl', '.bst', '.def', '.cfg', '.tikz', '.clo',
]);
const IGNORED_DIRS = new Set([
  '.git', 'node_modules', '.tlda', 'build-cache', '_output', '_site', '_freeze', 'dist',
]);

// Standard LaTeX layout, counter, sectioning, and citation hooks that must never
// be expanded as inline text macros.
export const PROTECTED_MACRO_NAMES = new Set([
  'arraystretch', 'baselinestretch', 'tabcolsep', 'extrarowheight', 'fboxsep', 'fboxrule',
  'thesection', 'thesubsection', 'thesubsubsection', 'theequation', 'thefigure', 'thetable',
  'theenumi', 'theenumii', 'theenumiii', 'labelenumi', 'labelenumii', 'labelitemi', 'labelitemii',
  'bibname', 'refname', 'contentsname', 'figurename', 'tablename',
  'abstractname', 'appendixname', 'proofname', 'qedsymbol',
  'maketitle', 'title', 'author', 'date', 'thanks', 'footnote',
  'cite', 'citet', 'citep', 'citealp', 'citealt', 'citeauthor', 'citeyear',
  'ref', 'eqref', 'pageref', 'autoref', 'cref', 'Cref', 'label',
  'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'caption',
  'begin', 'end', 'item', 'includegraphics', 'input', 'include', 'bibliography', 'bibliographystyle',
  'emph', 'textbf', 'textit', 'texttt', 'textrm', 'textsf', 'textsc',
  'frac', 'dfrac', 'tfrac', 'sum', 'prod', 'int', 'lim', 'sup', 'inf', 'max', 'min',
  'mathbb', 'mathcal', 'mathbf', 'mathrm', 'mathsf', 'mathtt', 'mathfrak', 'mathscr', 'boldsymbol',
  'operatorname', 'sqrt', 'overline', 'underline', 'hat', 'widehat', 'tilde', 'widetilde', 'bar', 'vec', 'dot', 'ddot',
  'left', 'right', 'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr', 'Biggl', 'Biggr',
]);

export function stripTexComment(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (line[i] === '%') return line.slice(0, i);
  }
  return line;
}

export function scanBalancedGroup(str, pos) {
  while (pos < str.length && /\s/.test(str[pos])) pos++;
  if (str[pos] !== '{') return null;
  let depth = 1;
  let i = pos + 1;
  while (i < str.length && depth > 0) {
    if (str[i] === '\\') {
      i += 2;
      continue;
    }
    if (str[i] === '{') depth++;
    else if (str[i] === '}') depth--;
    i++;
  }
  if (depth !== 0) return null;
  return { content: str.slice(pos + 1, i - 1), start: pos, end: i };
}

export function scanOptionalBracket(str, pos) {
  while (pos < str.length && /[ \t]/.test(str[pos])) pos++;
  if (str[pos] !== '[') return null;
  let depth = 1;
  let i = pos + 1;
  while (i < str.length && depth > 0) {
    if (str[i] === '\\') {
      i += 2;
      continue;
    }
    if (str[i] === '[') depth++;
    else if (str[i] === ']') depth--;
    i++;
  }
  if (depth !== 0) return null;
  return { content: str.slice(pos + 1, i - 1), start: pos, end: i };
}

function copyTexTreeToScratch(rootDir, scratchDir) {
  const sourceFiles = [];
  function walk(currSrc, currDst) {
    fs.mkdirSync(currDst, { recursive: true });
    const entries = fs.readdirSync(currSrc, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      const srcPath = path.join(currSrc, ent.name);
      const dstPath = path.join(currDst, ent.name);
      if (ent.isDirectory()) {
        walk(srcPath, dstPath);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (TEX_CLOSURE_EXTS.has(ext)) {
          const bytes = fs.readFileSync(srcPath);
          fs.writeFileSync(dstPath, bytes);
          const rel = path.relative(rootDir, srcPath).replace(/\\/g, '/');
          sourceFiles.push({ rel, sha256: sha256Buffer(bytes), bytes: bytes.length });
        }
      }
    }
  }
  walk(rootDir, scratchDir);
  return sourceFiles;
}

function tagScratchFilesForProvenance(scratchDir, { expandBbl = false } = {}) {
  const fileTable = [];
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!ent.isFile() || !/\.(tex|bbl)$/i.test(ent.name)) continue;
      const rel = path.relative(scratchDir, full).replace(/\\/g, '/');
      const fileIdx = fileTable.length;
      fileTable.push(rel);
      const raw = fs.readFileSync(full, 'utf8');
      const endsWithNewline = /\r?\n$/.test(raw);
      const lines = raw.split(/\r?\n/);
      let inVerbatim = false;
      const standaloneInputRe = /^(?:\\(?:input|include)\s*\{[^{}]+\}|\\(?:sub)?import\s*\{[^{}]+\}\s*\{[^{}]+\})$/;
      const standaloneBibRe = /^\\bibliography\s*\{[^{}]+\}$/;
      const tagged = lines.map((line, idx) => {
        if (/\\begin\{(?:verbatim|lstlisting|minted|comment)\*?\}/.test(line)) inVerbatim = true;
        let out = line;
        if (!inVerbatim) {
          const codeTrimmed = stripTexComment(line).trim();
          const isExpandedDirective = standaloneInputRe.test(codeTrimmed) || (expandBbl && standaloneBibRe.test(codeTrimmed));
          const isUnterminatedFinalLine = !endsWithNewline && idx === lines.length - 1;
          const hasUnescapedComment = stripTexComment(line).length < line.length;
          if (!/\S/.test(line) || isExpandedDirective) {
            // Leave blank/whitespace-only lines and expanded standalone directives
            // untagged so latexpand preserves exact boundary newlines, while still
            // tagging unexpanded \bibliography{...} commands when no .bbl is present.
            out = line;
          } else if (isUnterminatedFinalLine && !hasUnescapedComment) {
            // An included file without a trailing newline and without a trailing
            // comment has $in_comment == 0 in latexpand; keep zero `%` characters
            // during latexpand splicing, then normalize to EOL %__PE_SRC:...__
            // immediately after latexpand finishes.
            out = `${line}@@__PE_UNTERM_SRC:${fileIdx}:${idx + 1}__@@`;
          } else {
            out = `${line}%__PE_SRC:${fileIdx}:${idx + 1}__`;
          }
        }
        if (/\\end\{(?:verbatim|lstlisting|minted|comment)\*?\}/.test(line)) inVerbatim = false;
        return out;
      });
      fs.writeFileSync(full, tagged.join('\n'), 'utf8');
    }
  }
  walk(scratchDir);
  return fileTable;
}

function stripProvenanceTags(taggedTex, fileTable) {
  const rawLines = taggedTex.split(/\r?\n/);
  const lines = [];
  const lineMap = [];
  let lastKnown = [0, 1];
  for (const rawLine of rawLines) {
    const hits = [...rawLine.matchAll(/%__PE_SRC:(\d+):(\d+)__/g)];
    if (hits.length > 0) {
      const first = hits[0];
      const fIdx = Number(first[1]);
      const lineNo = Number(first[2]);
      if (fIdx >= 0 && fIdx < fileTable.length && lineNo >= 1) {
        lastKnown = [fIdx, lineNo];
      }
    } else if (!/\S/.test(rawLine)) {
      lastKnown = [lastKnown[0], lastKnown[1] + 1];
    }
    lineMap.push([lastKnown[0], lastKnown[1]]);
    lines.push(rawLine.replace(/%__PE_SRC:\d+:\d+__/g, ''));
  }
  return {
    cleanTex: lines.join('\n'),
    sourceMap: {
      version: 1,
      entry: fileTable[0] || 'main.tex',
      files: fileTable,
      lines: lineMap,
    },
  };
}

export function lookupSourceLine(sourceMap, flattenedLine1Based) {
  if (!sourceMap || !Array.isArray(sourceMap.lines) || !Array.isArray(sourceMap.files)) return null;
  const idx = Math.max(0, Math.min(sourceMap.lines.length - 1, Number(flattenedLine1Based) - 1));
  const pair = sourceMap.lines[idx];
  if (!pair) return null;
  return {
    file: sourceMap.files[pair[0]] || sourceMap.entry || 'main.tex',
    line: pair[1] || 1,
  };
}

/**
 * Pure-JS fallback for `\input` / `\include` / `\bibliography` (.bbl) expansion
 * when `latexpand` is unavailable on a minimal host.
 */
function fallbackJsExpandInputs(scratchDir, entryRel, bblRel, stack = new Set()) {
  const fullPath = path.join(scratchDir, entryRel);
  if (!fs.existsSync(fullPath)) return '';
  const realKey = path.normalize(fullPath);
  if (stack.has(realKey)) return `% [cycle skipped: ${entryRel}]\n`;
  const nextStack = new Set(stack);
  nextStack.add(realKey);

  const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
  const out = [];
  const includeRe = /^((?:[^%\\]|\\.)*)\\(input|include)\s*\{([^}]+)\}(.*)$/;
  const bibRe = /^((?:[^%\\]|\\.)*)\\bibliography\s*\{[^}]+\}(.*)$/;

  for (const line of lines) {
    if (bblRel) {
      const bm = line.match(bibRe);
      if (bm && fs.existsSync(path.join(scratchDir, bblRel))) {
        if (bm[1].trim()) out.push(bm[1]);
        out.push(fs.readFileSync(path.join(scratchDir, bblRel), 'utf8').replace(/\r?\n$/, ''));
        if (bm[2].trim() && !bm[2].trim().startsWith('%__PE_SRC:')) out.push(bm[2]);
        continue;
      }
    }
    const m = line.match(includeRe);
    if (!m) {
      out.push(line);
      continue;
    }
    const [, before, kind, rawTarget, after] = m;
    let targetRel = rawTarget.trim();
    if (!path.extname(targetRel)) targetRel += '.tex';
    const candidateFromRoot = path.join(scratchDir, targetRel);
    const candidateFromCurr = path.join(path.dirname(fullPath), targetRel);
    const resolvedFull = fs.existsSync(candidateFromRoot)
      ? candidateFromRoot
      : (fs.existsSync(candidateFromCurr) ? candidateFromCurr : null);
    if (!resolvedFull) {
      out.push(line);
      continue;
    }
    const childRel = path.relative(scratchDir, resolvedFull).replace(/\\/g, '/');
    if (before.trim()) out.push(before);
    if (kind === 'include') out.push('\\clearpage{}');
    out.push(fallbackJsExpandInputs(scratchDir, childRel, null, nextStack).replace(/\r?\n$/, ''));
    if (kind === 'include') out.push('\\clearpage{}');
    const cleanAfter = after.replace(/%__PE_SRC:\d+:\d+__/g, '').trim();
    if (cleanAfter && !cleanAfter.startsWith('%')) out.push(after);
  }
  return out.join('\n');
}

function buildLineOffsetIndex(tex) {
  const lines = tex.split('\n');
  const offsets = [];
  let acc = 0;
  for (const l of lines) {
    offsets.push(acc);
    acc += l.length + 1;
  }
  return function lineAtOffset(off) {
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= off) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  };
}

/**
 * Extract and classify author macro definitions from the flattened TeX preamble.
 */
export function extractAuthorMacros(cleanFlattenedTex, sourceMap) {
  const docIdx = cleanFlattenedTex.indexOf('\\begin{document}');
  const scanLimit = docIdx >= 0 ? docIdx : cleanFlattenedTex.length;
  const lines = cleanFlattenedTex.split('\n');
  const masked = lines.map(l => {
    const stripped = stripTexComment(l);
    return stripped + ' '.repeat(l.length - stripped.length);
  }).join('\n');
  const lineAtOffset = buildLineOffsetIndex(cleanFlattenedTex);
  const provAt = off => lookupSourceLine(sourceMap, lineAtOffset(off)) || { file: sourceMap?.entry || 'main.tex', line: 1 };

  // Detect control sequences coupled to \let anywhere in the preamble/document
  const letTouched = new Set();
  const reLet = /\\let\s*\\([A-Za-z@]+)\s*=?\s*\\([A-Za-z@]+)/g;
  let m;
  while ((m = reLet.exec(masked)) !== null) {
    letTouched.add(m[1]);
    letTouched.add(m[2]);
  }

  // Detect \makeatletter ... \makeatother regions
  const atRegions = [];
  const reAt = /\\makeat(letter|other)\b/g;
  let atStart = null;
  while ((m = reAt.exec(masked)) !== null && m.index < scanLimit) {
    if (m[1] === 'letter' && atStart === null) atStart = m.index;
    else if (m[1] === 'other' && atStart !== null) {
      atRegions.push([atStart, m.index]);
      atStart = null;
    }
  }
  const inAtRegion = idx => atRegions.some(([a, b]) => idx >= a && idx <= b);

  const records = [];

  // 1) \newcommand / \renewcommand / \providecommand
  const reNewCmd = /\\(newcommand|renewcommand|providecommand)(\*?)\s*/g;
  while ((m = reNewCmd.exec(masked)) !== null && m.index < scanLimit) {
    const kind = m[1];
    const star = m[2];
    let pos = m.index + m[0].length;
    let cmdName = null;
    if (masked[pos] === '{') {
      const g = scanBalancedGroup(masked, pos);
      if (!g) continue;
      const cm = g.content.trim().match(/^\\([A-Za-z@]+)$/);
      if (!cm) continue;
      cmdName = cm[1];
      pos = g.end;
    } else if (masked[pos] === '\\') {
      const cm = masked.slice(pos).match(/^\\([A-Za-z@]+)/);
      if (!cm) continue;
      cmdName = cm[1];
      pos += cm[0].length;
    } else {
      continue;
    }

    let numArgs = 0;
    let hasOptDefault = false;
    const b1 = scanOptionalBracket(masked, pos);
    if (b1) {
      if (!/^\d+$/.test(b1.content.trim())) continue;
      numArgs = Number(b1.content.trim());
      pos = b1.end;
      const b2 = scanOptionalBracket(masked, pos);
      if (b2) {
        hasOptDefault = true;
        pos = b2.end;
      }
    }
    const bodyGroup = scanBalancedGroup(masked, pos);
    if (!bodyGroup) continue;

    const rawDefinition = cleanFlattenedTex.slice(m.index, bodyGroup.end).trim();
    const rawBody = cleanFlattenedTex.slice(bodyGroup.start + 1, bodyGroup.end - 1);
    const cleanBody = rawBody.split('\n').map(stripTexComment).join(' ').trim();
    const provenance = provAt(m.index);

    let preserveReason = null;
    if (hasOptDefault) preserveReason = 'optional-default-arg';
    else if (cleanBody.length === 0) preserveReason = 'empty-body';
    else if (star === '*') preserveReason = 'short-star-form';
    else if (numArgs > 9) preserveReason = 'too-many-args';
    else if (kind === 'providecommand') preserveReason = 'providecommand';
    else if (inAtRegion(m.index) || !/^[A-Za-z]+$/.test(cmdName) || cleanBody.includes('@')) preserveReason = 'at-internal';
    else if (PROTECTED_MACRO_NAMES.has(cmdName)) preserveReason = 'protected-standard-hook';
    else if (letTouched.has(cmdName)) preserveReason = 'let-coupled';
    else if (/##|\\(?:newcommand|renewcommand|providecommand|def|gdef|edef|xdef|let|csname)\b/.test(cleanBody)) {
      preserveReason = 'meta-definition';
    }

    records.push({
      offset: m.index,
      cmdName,
      kind,
      numArgs,
      body: cleanBody,
      rawDefinition,
      provenance,
      eligible: preserveReason === null,
      preserveReason,
    });
  }

  // 2) \DeclareMathOperator / \DeclareMathOperator*
  const reDmo = /\\DeclareMathOperator(\*?)\s*/g;
  while ((m = reDmo.exec(masked)) !== null && m.index < scanLimit) {
    const star = m[1];
    const g1 = scanBalancedGroup(masked, m.index + m[0].length);
    if (!g1) continue;
    const cm = g1.content.trim().match(/^\\([A-Za-z]+)$/);
    if (!cm) continue;
    const cmdName = cm[1];
    const g2 = scanBalancedGroup(masked, g1.end);
    if (!g2) continue;
    const rawDefinition = cleanFlattenedTex.slice(m.index, g2.end).trim();
    const opText = cleanFlattenedTex.slice(g2.start + 1, g2.end - 1).split('\n').map(stripTexComment).join(' ').trim();
    const provenance = provAt(m.index);

    let preserveReason = null;
    if (!opText) preserveReason = 'empty-body';
    else if (PROTECTED_MACRO_NAMES.has(cmdName)) preserveReason = 'protected-standard-hook';
    else if (letTouched.has(cmdName)) preserveReason = 'let-coupled';

    records.push({
      offset: m.index,
      cmdName,
      kind: `DeclareMathOperator${star}`,
      numArgs: 0,
      body: `\\operatorname${star}{${opText}}`,
      rawDefinition,
      provenance,
      eligible: preserveReason === null,
      preserveReason,
    });
  }

  // 3) \DeclarePairedDelimiter*
  const reDpd = /\\DeclarePairedDelimiter(?:X|XPP)?\s*/g;
  while ((m = reDpd.exec(masked)) !== null && m.index < scanLimit) {
    const g1 = scanBalancedGroup(masked, m.index + m[0].length);
    if (!g1) continue;
    let endPos = g1.end;
    const opt = scanOptionalBracket(masked, endPos);
    if (opt) endPos = opt.end;
    const g2 = scanBalancedGroup(masked, endPos);
    const g3 = g2 ? scanBalancedGroup(masked, g2.end) : null;
    const finalEnd = g3 ? g3.end : (g2 ? g2.end : g1.end);
    const cmdMatch = g1.content.trim().match(/^\\([A-Za-z@]+)$/);
    records.push({
      offset: m.index,
      cmdName: cmdMatch ? cmdMatch[1] : g1.content.trim(),
      kind: 'DeclarePairedDelimiter',
      numArgs: 1,
      body: null,
      rawDefinition: cleanFlattenedTex.slice(m.index, finalEnd).trim(),
      provenance: provAt(m.index),
      eligible: false,
      preserveReason: 'paired-delimiter',
    });
  }

  // 4) Simple single-line \def / \let declarations for provenance visibility in macros.tex
  const reDefLine = /^[ \t]*(\\(?:def|let)\s*\\[A-Za-z@]+[^\n]*)$/gm;
  while ((m = reDefLine.exec(masked)) !== null && m.index < scanLimit) {
    if (inAtRegion(m.index)) continue;
    const rawLine = cleanFlattenedTex.slice(m.index, m.index + m[0].length);
    const cleanDef = stripTexComment(rawLine).trim();
    if (!cleanDef) continue;
    const csMatch = cleanDef.match(/^\\(?:def|let)\s*\\([A-Za-z@]+)/);
    records.push({
      offset: m.index,
      cmdName: csMatch ? csMatch[1] : 'def',
      kind: cleanDef.startsWith('\\let') ? 'let' : 'def',
      numArgs: 0,
      body: null,
      rawDefinition: cleanDef,
      provenance: provAt(m.index),
      eligible: false,
      preserveReason: cleanDef.startsWith('\\let') ? 'let-alias' : 'tex-primitive-def',
    });
  }

  records.sort((a, b) => a.offset - b.offset);

  // Build unique eligible map (last definition in preamble wins on \renewcommand)
  const eligibleByName = new Map();
  for (const rec of records) {
    if (rec.eligible) {
      eligibleByName.set(rec.cmdName, rec);
    } else if (eligibleByName.has(rec.cmdName)) {
      // If a later \renewcommand made it unsafe/complex, do not expand stale earlier definition!
      eligibleByName.delete(rec.cmdName);
    }
  }

  const macrosTexLines = [
    '% macros.tex — Original author macro definitions with source provenance.',
    '% Generated by paper-export Stage 1 (authored files untouched).',
    '',
  ];
  for (const rec of records) {
    const status = eligibleByName.get(rec.cmdName) === rec
      ? 'expanded in flattened.tex'
      : `preserved (${rec.preserveReason || 'superseded'})`;
    macrosTexLines.push(`% source: ${rec.provenance.file}:${rec.provenance.line} [${status}]`);
    macrosTexLines.push(rec.rawDefinition);
    macrosTexLines.push('');
  }

  return {
    records,
    eligibleMacros: [...eligibleByName.values()],
    preservedMacros: records.filter(r => eligibleByName.get(r.cmdName) !== r),
    macrosTex: macrosTexLines.join('\n').trimEnd() + '\n',
  };
}

/**
 * Pure-JS safe balanced-group macro expander fallback when CTAN `de-macro` or
 * `python3` is unavailable on a host. Preserves `%` comments (including `%__PE_SRC` tags).
 */
export function expandSafeMacrosJs(bodyTex, eligibleMacros, { maxPasses = 8 } = {}) {
  if (!eligibleMacros.length) return bodyTex;
  const defs = new Map(eligibleMacros.map(d => [d.cmdName, d]));

  function expandOnce(input) {
    let changed = false;
    let out = '';
    let i = 0;
    while (i < input.length) {
      if (input[i] === '%') {
        const nl = input.indexOf('\n', i);
        if (nl < 0) {
          out += input.slice(i);
          break;
        }
        out += input.slice(i, nl + 1);
        i = nl + 1;
        continue;
      }
      if (input[i] !== '\\') {
        out += input[i++];
        continue;
      }
      const nextCh = input[i + 1] || '';
      if (!/[A-Za-z]/.test(nextCh)) {
        out += input.slice(i, i + 2);
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < input.length && /[A-Za-z]/.test(input[j])) j++;
      const name = input.slice(i + 1, j);
      const def = defs.get(name);
      if (!def) {
        out += input.slice(i, j);
        i = j;
        continue;
      }
      let cursor = j;
      const args = [];
      let ok = true;
      if (def.numArgs === 0) {
        // Consume empty `{}` delimiter after 0-arg macro if present? Wait: in TeX `\foo{}` passes empty group after `\foo`, keeping `{}` safe, whereas `\foo bar` eats spaces after control word!
        while (cursor < input.length && (input[cursor] === ' ' || input[cursor] === '\t')) cursor++;
      } else {
        for (let a = 0; a < def.numArgs; a++) {
          while (cursor < input.length && /[ \t]/.test(input[cursor])) cursor++;
          if (input[cursor] === '{') {
            const g = scanBalancedGroup(input, cursor);
            if (!g) { ok = false; break; }
            args.push(g.content);
            cursor = g.end;
          } else if (input[cursor] === '\\' && /[A-Za-z]/.test(input[cursor + 1] || '')) {
            let k = cursor + 1;
            while (k < input.length && /[A-Za-z]/.test(input[k])) k++;
            args.push(input.slice(cursor, k));
            cursor = k;
          } else if (cursor < input.length && input[cursor] !== '\n' && input[cursor] !== '%') {
            args.push(input[cursor]);
            cursor++;
          } else {
            ok = false;
            break;
          }
        }
      }
      if (!ok) {
        out += input.slice(i, j);
        i = j;
        continue;
      }
      let expanded = def.body;
      for (let a = 0; a < args.length; a++) {
        expanded = expanded.split(`#${a + 1}`).join(args[a]);
      }
      // Prevent token merging if expansion ends with `\controlword` and next char is a letter
      if (/\\[A-Za-z]+$/.test(expanded) && /[A-Za-z]/.test(input[cursor] || '')) {
        expanded += ' ';
      }
      out += expanded;
      i = cursor;
      changed = true;
    }
    return { text: out, changed };
  }

  let current = bodyTex;
  for (let pass = 0; pass < maxPasses; pass++) {
    const { text, changed } = expandOnce(current);
    current = text;
    if (!changed) break;
  }
  return current;
}

/**
 * Stage 1 entry point: flatten a multi-file TeX project into `flattened.tex`,
 * `source-map.json`, and `macros.tex` without modifying authored files.
 */
export function flattenTex(entryTexPath, {
  outDir = null,
  rootDir = null,
  expandMacros = true,
  preferDeMacro = true,
  preferJsFallback = false,
} = {}) {
  const absEntry = path.resolve(entryTexPath);
  if (!fs.existsSync(absEntry) || !fs.statSync(absEntry).isFile()) {
    throw new Error(`TeX entry file not found: ${absEntry}`);
  }
  const paperRoot = rootDir ? path.resolve(rootDir) : path.dirname(absEntry);
  const entryRel = path.relative(paperRoot, absEntry).replace(/\\/g, '/');
  if (entryRel.startsWith('..') || path.isAbsolute(entryRel)) {
    throw new Error(`Entry TeX file ${absEntry} must reside inside rootDir ${paperRoot}`);
  }

  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-stage1-'));
  const diagnostics = [];

  try {
    const sourceFiles = copyTexTreeToScratch(paperRoot, scratchDir);
    const bblRel = entryRel.replace(/\.tex$/i, '.bbl');
    const hasBbl = fs.existsSync(path.join(scratchDir, bblRel));
    const fileTable = tagScratchFilesForProvenance(scratchDir, { expandBbl: hasBbl });

    let taggedFlattened = null;
    let flattenerUsed = 'js-fallback';
    const latexpandBin = preferJsFallback ? null : resolveSystemBinary('latexpand');
    if (latexpandBin) {
      const lxArgs = ['--keep-comments'];
      if (hasBbl) lxArgs.push('--expand-bbl', bblRel);
      lxArgs.push(entryRel);
      const lx = spawnSync(latexpandBin, lxArgs, {
        cwd: scratchDir,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 45_000,
      });
      if (lx.status === 0 && lx.stdout) {
        taggedFlattened = lx.stdout;
        flattenerUsed = 'latexpand';
      } else {
        diagnostics.push(`latexpand exited ${lx.status}; fell back to built-in input expander`);
      }
    }
    if (taggedFlattened === null) {
      taggedFlattened = fallbackJsExpandInputs(scratchDir, entryRel, hasBbl ? bblRel : null);
    }
    taggedFlattened = taggedFlattened.replace(
      /@@__PE_UNTERM_SRC:(\d+):(\d+)__@@([^\r\n]*)/g,
      (_m, fIdx, lineNo, tail) => {
        const existingTagIdx = tail.search(/%__PE_SRC:\d+:\d+__/);
        const tag = `%__PE_SRC:${fIdx}:${lineNo}__`;
        return existingTagIdx >= 0
          ? `${tail.slice(0, existingTagIdx)}${tag}${tail.slice(existingTagIdx)}`
          : `${tail}${tag}`;
      },
    );

    const preMacro = stripProvenanceTags(taggedFlattened, fileTable);
    const macroInfo = extractAuthorMacros(preMacro.cleanTex, preMacro.sourceMap);

    let finalTagged = taggedFlattened;
    let macroExpanderUsed = 'none';

    const docMarker = '\\begin{document}';
    const taggedDocIdx = taggedFlattened.indexOf(docMarker);

    if (expandMacros && macroInfo.eligibleMacros.length > 0 && taggedDocIdx >= 0) {
      const preambleTagged = taggedFlattened.slice(0, taggedDocIdx);
      const bodyTagged = taggedFlattened.slice(taggedDocIdx);

      const pythonBin = resolveSystemBinary('python3');
      const deMacroBin = preferDeMacro ? resolveSystemBinary('de-macro') : null;
      let expandedBody = null;

      if (pythonBin && deMacroBin) {
        const dmDir = path.join(scratchDir, '_pe_demacro');
        fs.mkdirSync(dmDir, { recursive: true });
        const styLines = macroInfo.eligibleMacros.map(
          d => `\\newcommand{\\${d.cmdName}}${d.numArgs > 0 ? `[${d.numArgs}]` : ''}{${d.body}}`,
        );
        fs.writeFileSync(path.join(dmDir, 'pejob-private.sty'), styLines.join('\n') + '\n', 'utf8');
        fs.writeFileSync(
          path.join(dmDir, 'body.tex'),
          `\\documentclass{article}\n\\usepackage{pejob-private}\n${bodyTagged}`,
          'utf8',
        );
        const dmRun = spawnSync(pythonBin, ['-W', 'ignore', deMacroBin, 'body.tex'], {
          cwd: dmDir,
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
          timeout: 45_000,
        });
        const cleanBodyPath = path.join(dmDir, 'body-clean.tex');
        if (dmRun.status === 0 && fs.existsSync(cleanBodyPath)) {
          const wrapperOut = fs.readFileSync(cleanBodyPath, 'utf8');
          const innerDocIdx = wrapperOut.indexOf(docMarker);
          if (innerDocIdx >= 0) {
            expandedBody = wrapperOut.slice(innerDocIdx);
            macroExpanderUsed = 'de-macro';
          }
        } else {
          const reason = ((dmRun.stderr || '') + ' ' + (dmRun.stdout || '')).trim().slice(-200);
          diagnostics.push(`de-macro exited ${dmRun.status} (${reason}); fell back to built-in safe macro expander`);
        }
      }

      if (expandedBody === null) {
        try {
          expandedBody = expandSafeMacrosJs(bodyTagged, macroInfo.eligibleMacros);
          macroExpanderUsed = 'js-safe-expander';
        } catch (err) {
          diagnostics.push(`JS macro expander failed (${err.message}); keeping unexpanded latexpand output`);
          expandedBody = bodyTagged;
          macroExpanderUsed = 'fallback-unexpanded';
        }
      }

      finalTagged = preambleTagged + expandedBody;
    }

    const post = stripProvenanceTags(finalTagged, fileTable);
    post.sourceMap.entry = entryRel;

    let writtenPaths = null;
    if (outDir) {
      const absOut = path.resolve(outDir);
      fs.mkdirSync(absOut, { recursive: true });
      const flattenedPath = path.join(absOut, 'flattened.tex');
      const sourceMapPath = path.join(absOut, 'source-map.json');
      const macrosPath = path.join(absOut, 'macros.tex');
      fs.writeFileSync(flattenedPath, post.cleanTex, 'utf8');
      fs.writeFileSync(sourceMapPath, JSON.stringify(post.sourceMap, null, 2) + '\n', 'utf8');
      fs.writeFileSync(macrosPath, macroInfo.macrosTex, 'utf8');
      writtenPaths = { outDir: absOut, flattenedPath, sourceMapPath, macrosPath };
    }

    return {
      entryPath: absEntry,
      paperRoot,
      entryRel,
      flattenedTex: post.cleanTex,
      sourceMap: post.sourceMap,
      macrosTex: macroInfo.macrosTex,
      eligibleMacros: macroInfo.eligibleMacros,
      preservedMacros: macroInfo.preservedMacros,
      sourceFiles,
      flattenerUsed,
      macroExpanderUsed,
      diagnostics,
      ...(writtenPaths || {}),
    };
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}
