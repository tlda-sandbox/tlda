'use strict'
const vscode = require('vscode')
const { createHash, randomBytes } = require('node:crypto')
const { request } = require('./classroom-upload')

// Signing an editor in. The class website asks the student, in the browser they
// already use, and hands this editor a one-use code that only it can trade in.
const secretKey = server => `tldaClassroom.studentToken:${server}`
const waiting = new Map()
let secrets = null
let memory = null
let onConnected = () => {}

/**
 * Keep sign-ins where `context` keeps them, and listen for the website's
 * answer. `connected` runs when the website connects this editor by itself.
 */
function installConnect(context, connected = () => {}) {
  secrets = context.secrets
  memory = context.globalState
  onConnected = connected
  context.subscriptions.push(vscode.window.registerUriHandler({ handleUri: receiveCode }))
}

const savedSignIn = server => secrets.get(secretKey(server))
/** The class server this editor was last connected to, for a homework that doesn't name one. */
const lastServer = context => context.globalState?.get('tldaClassroom.lastServer')

/** Trade a code for this editor's own sign-in, and keep it. */
async function redeem({ server, code, verifier }) {
  const response = await request(new URL('/api/classroom/connect/redeem', server), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transferCode: code, verifier }), silence: 15_000,
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result?.enrollmentToken) throw new Error(result?.error || `The class server did not accept this code (${response.status}).`)
  await secrets.store(secretKey(server), result.enrollmentToken)
  await memory?.update('tldaClassroom.lastServer', server)
  void vscode.window.showInformationMessage(`Connected to ${result.course.title} as ${result.student.displayName}. You can hand in homework from here.`)
  return result.enrollmentToken
}

/** The link the website opens: an answer to a question asked here, or Connect pressed on the website itself. */
async function receiveCode(uri) {
  if (uri.path !== '/classroom-code') return
  const params = new URLSearchParams(uri.query)
  const code = params.get('code') || '', state = params.get('state') || ''
  try {
    if (state) {
      const asked = waiting.get(state)
      // Not asked for by this window: somebody else's link, or one already used.
      if (!asked) throw new Error('This link was not asked for here, or was already used. Submit again to connect.')
      return asked.answer(code)
    }
    const server = new URL(params.get('server') || '')
    if (server.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(server.hostname)) throw new Error('That class link is not valid.')
    await redeem({ server: server.origin, code })
    void onConnected()
  } catch (error) { await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)) }
}

/**
 * This editor's sign-in for `server`, asking the student for one when there is
 * none. Answers null when they give up. A code can also be pasted, for a
 * browser that cannot open the editor. With `again`, the class server has said
 * it does not know the one held here: a new one is asked for, and replaces it
 * only when there is one, so a server that was wrong for a while costs nothing.
 */
async function connect({ server, assignmentId, again = false }) {
  const held = again ? null : await savedSignIn(server)
  if (held) return held
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const page = new URL('/api/classroom/connect', server)
  for (const [key, value] of Object.entries({ state, scheme: vscode.env.uriScheme, assignment: assignmentId,
    challenge: createHash('sha256').update(verifier).digest('base64url') })) page.searchParams.set(key, value)
  const closeInput = new vscode.CancellationTokenSource()
  try {
    const answered = new Promise(resolve => waiting.set(state, { answer: resolve }))
    await vscode.env.openExternal(vscode.Uri.parse(page.href, true))
    const code = await Promise.race([answered, vscode.window.showInputBox({
      ignoreFocusOut: true,
      title: 'Connect to your class',
      prompt: 'Choose Connect on the page that just opened in your browser. If nothing happens here after that, paste the code it shows.',
    }, closeInput.token).then(typed => typed?.trim() || null)])
    return code ? await redeem({ server, code, verifier }) : null
  } finally {
    waiting.delete(state)
    closeInput.cancel()
  }
}

module.exports = { connect, installConnect, lastServer, receiveCode, savedSignIn }
