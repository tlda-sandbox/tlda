// The private pages. The browser side of a passkey is a few lines here
// because current browsers convert the JSON themselves.
import { createHash } from 'node:crypto'

const STYLE = 'body{font:17px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem;color:#1c1c1e;background:#fff}h1{font-size:1.4rem}label{display:block;padding:.5rem 0}input[type=radio]{width:auto;margin:0 .6rem 0 0}button,input:not([type=radio]){font:inherit;padding:.6rem 1rem;border-radius:.5rem;border:1px solid #8886;width:100%;box-sizing:border-box;margin:.35rem 0}button{background:#1c1c1e;color:#fff;border:0}code{overflow-wrap:anywhere;font-size:.85em}#said{min-height:3em}small{color:#666}@media(prefers-color-scheme:dark){body{background:#1c1c1e;color:#f2f2f7}button{background:#f2f2f7;color:#1c1c1e}input{background:#2c2c2e;color:inherit}small{color:#aaa}}'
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
    const who = document.querySelector('input[name=who]:checked')
    if (document.querySelector('input[name=who]') && !who) throw new Error('Choose the app first.')
    const typed = code ? { code: code.value } : who ? { who: who.value } : {}
    const options = await post(base + '/options', typed)
    const credential = code
      ? await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) })
      : await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) })
    const done = await post(base + '/verify', { ...typed, challenge: options.challenge, credential: credential.toJSON() })
    if (done.next) location.href = done.next
    else { said.textContent = done.said; go.hidden = true; if (code) code.hidden = true }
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

// What the owner agrees to, in the words of each app.
const CONNECT = {
  claude: ['claude.ai', 'Claude\'s chats will be able to read and search conversations and papers in tlda, and to message anyone there, including agents that run commands.'],
  gemini: ['gemini.google.com', 'Gemini\'s chats will be able to read the projects on their list, and to read and send messages in tlda, also to agents that run commands.'],
  muse: ['muse.ai', 'Muse will be able to read the projects on its list, and to read and answer messages in tlda, also from and to agents that run commands.'],
}
export const connectPage = ({ id, label, redirectUri }) => page(`Connect ${label} to tlda`,
  `<p><b>If you continue:</b> ${CONNECT[id][1]}</p>
<p>${label} (<b>${CONNECT[id][0]}</b>) gets the answer at the one address set for it in tlda: <code>${redirectUri}</code></p>
<p>This connects whichever ${label} account you started from. tlda can't see which one that is, so check that it's <b>yours</b>.</p>
<p><b>Only continue if you just started connecting ${label} yourself.</b> If somebody sent you this link, close it.</p>
<button id="go">Connect with your passkey</button>`)
export const expectPage = visitors => page('Which app are you connecting?',
  `<p>tlda then expects that one app for ten minutes. Nothing is connected yet: you approve it on a second page.</p>
${visitors.map(({ id, label }) => `<label><input type="radio" name="who" value="${id}"> ${label}</label>`).join('\n')}
<p><b>Only continue if this was your own idea.</b> If somebody sent you this link, close it.</p>
<button id="go">Expect it, with your passkey</button>`)
export const savePage = () => page('Save a passkey',
  `<p>Type the code that Terminal shows, then save a passkey on this device.</p>
<input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Code" placeholder="XXXXX-XXXXX">
<button id="go">Save a passkey</button>`)
