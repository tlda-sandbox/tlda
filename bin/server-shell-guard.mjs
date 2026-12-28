#!/usr/bin/env node
// Nothing is inserted into a shell command on the server, or in the tools
// server each agent runs.
//
// Until December 2026 `GET …/history/shadow/at?time=` put its `time` straight
// into `git log --before="…"`, so anyone who could read a project could run a
// command on the server. A shell reads names, paths and request text as code,
// however they are quoted. `execFile` and `spawn` take them as arguments.
//
// `exec` and `execSync` are allowed for a command written out in full, which
// is where a shell is some use: redirection, `||`.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import ts from 'typescript'
import { ROOT } from './lib/discover-tests.mjs'

const SHELLS = new Set(['exec', 'execSync'])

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
  const fixed = node => !!node && (ts.isStringLiteralLike(node) || (ts.isBinaryExpression(node) && fixed(node.left) && fixed(node.right)))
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

  const check = node => {
    const report = () => { const { line } = source.getLineAndCharacterOfPosition(node.getStart(source)); found.push({ line: line + 1, text: node.getText(source).split('\n')[0].slice(0, 120) }) }
    if (ts.isCallExpression(node) && isShell(node.expression) && !fixed(node.arguments[0]) && !passesOn(enclosing(node), node.arguments[0])) report()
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
  const files = execFileSync('git', ['ls-files', '--', 'server/*.mjs', 'shared/*.mjs', 'mcp-server/*.mjs'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(file => file && !/\.test\.mjs$|\/(fixtures|test-support)\//.test(file))
  const problems = files.flatMap(file => shellCallsWithInsertions(readFileSync(join(ROOT, file), 'utf8'), file).map(({ line, text }) => `${file}:${line}  ${text}`))
  if (problems.length) {
    console.error(`server-shell-guard: ${problems.length} shell command(s) with something inserted. Use execFile or spawn, with the inserted parts as arguments:\n  ${problems.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`server-shell-guard: ${files.length} server, shared and tools-server files; no shell command has anything inserted`)
}
