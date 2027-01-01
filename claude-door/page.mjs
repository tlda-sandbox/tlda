// The two private pages. The browser side of a passkey is a few lines here
// because current browsers convert the JSON themselves.
import { createHash } from 'node:crypto'

const STYLE = 'body{font:17px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem;color:#1c1c1e;background:#fff}h1{font-size:1.4rem}button,input{font:inherit;padding:.6rem 1rem;border-radius:.5rem;border:1px solid #8886;width:100%;box-sizing:border-box;margin:.35rem 0}button{background:#1c1c1e;color:#fff;border:0}#said{min-height:3em}small{color:#666}@media(prefers-color-scheme:dark){body{background:#1c1c1e;color:#f2f2f7}button{background:#f2f2f7;color:#1c1c1e}input{background:#2c2c2e;color:inherit}small{color:#aaa}}'
const SCRIPT = `
const said = document.getElementById('said'), go = document.getElementById('go'), code = document.getElementById('code')
const post = async (path, body) => {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const value = await res.json().catch(() => ({ error: 'The sign-in page did not answer. Nothing was changed.' }))
  if (!res.ok) throw new Error(value.error)
  return value
}
const base = location.pathname
go.onclick = async () => {
  go.disabled = true; said.textContent = ''
  try {
    const typed = code ? { code: code.value } : {}
    const options = await post(base + '/options', typed)
    const credential = code
      ? await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) })
      : await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) })
    const done = await post(base + '/verify', { ...typed, challenge: options.challenge, credential: credential.toJSON() })
    if (done.next) location.href = done.next
    else { said.textContent = done.said; go.hidden = true; code.hidden = true }
  } catch (error) {
    said.textContent = error.name === 'NotAllowedError' ? 'The passkey was not used. Nothing was changed.' : error.message
    go.disabled = false
  }
}`
const hash = text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': `default-src 'none'; style-src ${hash(STYLE)}; script-src ${hash(SCRIPT)}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
}
const page = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${STYLE}</style><h1>${title}</h1>${body}<p id="said" role="status"></p><script>${SCRIPT}</script></html>`

export const connectPage = (visitor = 'claude') => visitor === 'gemini'
  ? page('Connect Gemini to tlda',
    `<p>Gemini (<b>gemini.google.com</b>) is asking to use tlda as you. Its chats could read the projects on its list and message approved agents in tlda, including agents that run commands.</p>
<p><b>Only continue if you just started connecting Gemini yourself.</b> If somebody sent you this link, close it.</p>
<button id="go">Connect with your passkey</button>`)
  : page('Connect Claude to tlda',
    `<p>Claude (<b>claude.ai</b>) is asking to use tlda as you. Its chats could read and search conversations and papers, and message anyone in tlda, including agents that run commands.</p>
<p><b>Only continue if you just pressed Connect in Claude.</b> If somebody sent you this link, close it.</p>
<button id="go">Connect with your passkey</button>`)
export const savePage = () => page('Save a passkey',
  `<p>Type the code that Terminal shows, then save a passkey on this device.</p>
<input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Code" placeholder="XXXXX-XXXXX">
<button id="go">Save a passkey</button>`)
