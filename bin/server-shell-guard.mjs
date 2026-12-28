#!/usr/bin/env node
// Nothing is inserted into a shell command on the server, in the tools server
// each agent runs, or where agents are started and looked after.
//
// Until December 2026 `GET …/history/shadow/at?time=` put its `time` straight
// into `git log --before="…"`, so anyone who could read a project could run a
// command on the server. A shell reads names, paths and request text as code,
// however they are quoted. `execFile` and `spawn` take them as arguments.
//
// `exec`, `execSync` and `sh -c` are allowed for a command written out in full,
// which is where a shell is some use: redirection, `||`, a login shell's PATH.
// `sh -c 'command -v -- "$1"' sh NAME` passes it a value.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import ts from 'typescript'
import { ROOT } from './lib/discover-tests.mjs'

const SHELLS = new Set(['exec', 'execSync'])
const SHELL_PROGRAM = /^(\/\S*\/)?(ba|z|da|k)?sh$/, TAKES_COMMAND = /^-[a-z]*c$/
// Puts one value into shell text as a single word.
const QUOTES = new Set(['sq', 'shellQuote'])
// An agent's launch command is a shell line, handed to the sandbox to run.
// agent-launch/harness quotes each part as it goes in.
const RUNS_A_LAUNCH_COMMAND = new Set(['agent-launch/fence.mjs'])

/** The calls in a file that give a shell something other than a fixed command. */
export function shellCallsWithInsertions(text, file = 'file.mjs') {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found = [], shells = new Set(), modules = new Set()
  const isChildProcess = node => node && ts.isStringLiteralLike(node) && /^(node:)?child_process$/.test(node.text)
  const fromChildProcess = node => {
    while (node && (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node))) node = node.expression
    return !!node && ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require') && isChildProcess(node.arguments[0])
  }
  const isShell = node => ts.isIdentifier(node) ? shells.has(node.text)
    : ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && modules.has(node.expression.text) && SHELLS.has(node.name.text)
  const fixed = node => !!node && (ts.isStringLiteralLike(node) || (ts.isBinaryExpression(node) && fixed(node.left) && fixed(node.right))
    // ['one line', 'the next'].join('\n')
    || (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join'
      && ts.isArrayLiteralExpression(node.expression.expression) && [...node.expression.expression.elements, ...node.arguments].every(fixed)))
  /** A function that only passes its own first parameter on to a shell is a shell by another name. */
  const passesOn = (fn, command) => {
    const first = fn?.parameters?.[0]?.name
    return !!first && ts.isIdentifier(first) && ts.isIdentifier(command) && first.text === command.text
  }
  const enclosing = node => { while (node && !ts.isFunctionLike(node)) node = node.parent; return node }
  const nameOf = fn => fn?.name?.text ?? (fn?.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : null)

  const learn = node => {
    if (ts.isImportDeclaration(node) && isChildProcess(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings
      if (node.importClause?.name) modules.add(node.importClause.name.text)
      if (bindings && ts.isNamespaceImport(bindings)) modules.add(bindings.name.text)
      if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) if (SHELLS.has((item.propertyName ?? item.name).text)) shells.add(item.name.text)
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (fromChildProcess(node.initializer)) {
        if (ts.isIdentifier(node.name)) modules.add(node.name.text)
        else if (ts.isObjectBindingPattern(node.name)) for (const item of node.name.elements) if (SHELLS.has((item.propertyName ?? item.name).getText(source))) shells.add(item.name.getText(source))
      }
      const call = node.initializer
      if (ts.isIdentifier(node.name) && ts.isCallExpression(call) && /(^|\.)promisify$/.test(call.expression.getText(source)) && call.arguments[0] && isShell(call.arguments[0])) shells.add(node.name.text)
    }
    if (ts.isCallExpression(node) && isShell(node.expression) && node.arguments[0]) {
      const fn = enclosing(node), name = nameOf(fn)
      if (name && passesOn(fn, node.arguments[0])) shells.add(name)
    }
    ts.forEachChild(node, learn)
  }
  for (let known = -1; known !== shells.size + modules.size;) { known = shells.size + modules.size; learn(source) }

  const isShellProgram = node => !!node && (ts.isStringLiteralLike(node) ? SHELL_PROGRAM.test(node.text)
    : ts.isBinaryExpression(node) && (isShellProgram(node.left) || isShellProgram(node.right)))
  /** The command in `…, 'zsh', '-lc', command` or `run('zsh', ['-lc', command])`. */
  const shellCommand = list => {
    const at = list.elements.findIndex(item => ts.isStringLiteralLike(item) && TAKES_COMMAND.test(item.text))
    if (at < 0) return null
    const args = ts.isCallExpression(list.parent) ? list.parent.arguments : []
    const program = at ? list.elements[at - 1] : args[args.indexOf(list) - 1]
    return isShellProgram(program) ? list.elements[at + 1] ?? null : null
  }

  const check = node => {
    const report = () => { const { line } = source.getLineAndCharacterOfPosition(node.getStart(source)); found.push({ line: line + 1, text: node.getText(source).split('\n')[0].slice(0, 120) }) }
    if (ts.isCallExpression(node) && isShell(node.expression) && !fixed(node.arguments[0]) && !passesOn(enclosing(node), node.arguments[0])) report()
    if (ts.isArrayLiteralExpression(node)) { const command = shellCommand(node); if (command && !fixed(command)) report() }
    // `zsh -lc ${…}`
    if (ts.isTemplateSpan(node)) {
      const spans = node.parent.templateSpans, at = spans.indexOf(node), before = at ? spans[at - 1].literal.text : node.parent.head.text
      const quoted = ts.isCallExpression(node.expression) && QUOTES.has(node.expression.expression.getText(source))
      if (/(^|[\s/])(ba|z|da|k)?sh -[a-z]*c $/.test(before) && !quoted) report()
    }
    // spawn('…', { shell: true })
    if (ts.isCallExpression(node) && /(^|\.)(spawn|spawnSync|execFile|execFileSync)$/.test(node.expression.getText(source))) {
      const options = node.arguments.find(ts.isObjectLiteralExpression)
      if (options?.properties.some(p => ts.isPropertyAssignment(p) && p.name.getText(source) === 'shell' && p.initializer.kind !== ts.SyntaxKind.FalseKeyword)) report()
    }
    ts.forEachChild(node, check)
  }
  check(source)
  return found
}

if (import.meta.main) {
  const files = execFileSync('git', ['ls-files', '--', 'server/*.mjs', 'shared/*.mjs', 'mcp-server/*.mjs', 'daemon/*.mjs', 'agent-launch/*.mjs', 'agent-runtime/*.mjs'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(file => file && !RUNS_A_LAUNCH_COMMAND.has(file) && !/\.test\.mjs$|\/(fixtures|test-support)\//.test(file))
  const problems = files.flatMap(file => shellCallsWithInsertions(readFileSync(join(ROOT, file), 'utf8'), file).map(({ line, text }) => `${file}:${line}  ${text}`))
  if (problems.length) {
    console.error(`server-shell-guard: ${problems.length} shell command(s) with something inserted. Use execFile or spawn, with the inserted parts as arguments:\n  ${problems.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`server-shell-guard: ${files.length} files from the server, the tools server, the daemon and the launcher; no shell command has anything inserted`)
}
