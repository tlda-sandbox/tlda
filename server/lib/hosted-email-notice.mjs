// How a web chat that only an email can start hears that it has mail
// (docs/hosted-events.md, "Email for web chats"). The email names the agent and
// says nothing else. What has been sent is recorded on the unread message it was
// sent for, so reading the mail settles it and there is nothing else to keep.
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'

export const EMAIL_AGAIN_MS = 2 * 60 * 60 * 1000
// A chat that called within this time is at work and sees the mail for itself.
// Starting another run would cut it off.
export const AT_WORK_MS = 5 * 60 * 1000
// One that took its mail and has not acknowledged it is writing its answer, which
// has been seen to take half an hour without a call. Kept on the agent, so that a
// restart does not forget it, and given up after this long, for a run that died.
export const ANSWERING_MS = 90 * 60 * 1000
// Turning this on, or a long outage, must not start every chat that ever left
// something unread.
const RECENT_MS = 24 * 60 * 60 * 1000
const EMAILS_PER_DAY = 60
const TEXT = 'You have mail in tlda.'

// Nothing read since the last email: one more after two hours, then only for
// mail that came after that one.
export function emailDue({ newestUnreadId, last }, now) {
  if (!newestUnreadId) return false
  if (!last) return true
  return now - Date.parse(last.sent.at(-1)) >= EMAIL_AGAIN_MS && (last.sent.length === 1 || newestUnreadId > last.event_id)
}

const header = value => String(value).replace(/[\r\n]+/g, ' ').trim()
export function createEmailNoticeSender({ account, transport, now = Date.now }) {
  return ({ to, agent }) => transport.send({ envelopeFrom: account, to, raw: [
    `From: tlda <${header(account)}>`, `To: ${header(to)}`, `Subject: [tlda] ${header(agent)}`, `Date: ${new Date(now()).toUTCString()}`,
    `Message-ID: <${randomUUID()}@${header(account).split('@').pop()}>`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', TEXT].join('\r\n') })
}

// A web app in the owner's own Google account that mails its owner, so the email
// comes from them to them. It puts [tlda] in front of the subject itself. Its
// address is all it takes to use it: it is read from its file for each email, and
// no error carries it.
export async function sendByScript({ file, agent, get = fetch }) {
  let url
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || (stat.mode & 0o077)) throw new Error()
    url = new URL(readFileSync(file, 'utf8').trim())
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error()
  } catch { throw new Error('the file with the sender\'s address is missing, or not one https address in a file only the server\'s user can read') }
  let reply, text
  try {
    const signal = AbortSignal.timeout(30_000)
    reply = await get(url, { method: 'POST', redirect: 'manual', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject: header(agent), text: TEXT }) })
    // Google gives a script's answer at a second address.
    if ([301, 302, 303].includes(reply.status)) {
      const next = new URL(reply.headers.get('location'), url)
      if (next.protocol !== 'https:') throw new Error()
      reply = await get(next, { redirect: 'error', signal })
    }
    text = (await reply.text()).slice(0, 256).trim()
  } catch { throw new Error('the owner\'s mail script did not answer') }
  if (reply.status !== 200 || text !== 'sent') throw new Error(`the owner's mail script did not confirm the email (HTTP ${reply.status})`)
}

export function createHostedEmailNotice({ fleetStore, send, readableUnread, onSent = () => {}, now = Date.now, log = console }) {
  const sending = new Map(), seen = new Map()
  // One at a time, so that two agents cannot both take the day's last email.
  let turn = Promise.resolve()
  async function consider(binding, route, { reminders = true } = {}) {
    const id = binding.recipientId
    const row = await fleetStore.getAgent(id), took = Date.parse(row?.metadata?.hosted_mail_taken?.at || '') || -Infinity
    const called = seen.get(id) ?? -Infinity
    if (now() - called < AT_WORK_MS || (took > -Infinity && now() - Math.max(took, called) < ANSWERING_MS)) return { ok: true, status: 'chat-at-work' }
    const mail = await fleetStore.emailNoticeState(id, new Date(now() - RECENT_MS).toISOString())
    if (!emailDue(mail, now())) return { ok: true, status: mail.last ? 'already-emailed' : 'no-unread-mail' }
    if (!reminders && mail.last?.sent.length === 1) return { ok: true, status: 'reminder-later' }
    // Mail the chat may not read would start a run that finds nothing.
    if (!await readableUnread(binding)) return { ok: false, reason: 'no-mail-this-chat-can-read' }
    const limit = route.emailsPerDay ?? EMAILS_PER_DAY
    const today = await fleetStore.emailNoticesSent(await route.agents(), new Date(now() - RECENT_MS).toISOString())
    if (today.length >= limit) {
      // Marked as waiting, so that it is not forgotten once it is a day old.
      if (!mail.marked) await fleetStore.recordEmailNotice(id, { event_id: mail.newestUnreadId, sent: [], state: 'waiting' })
      const room = new Date(Date.parse(today[today.length - limit]) + RECENT_MS).toISOString()
      if (row?.metadata?.web_chat_room_at !== room) await onSent(id, { web_chat_room_at: room })
      return { ok: false, status: 'daily-limit', reason: `all ${limit} emails for this day are used; the next one can go at ${room}` }
    }
    const agent = row?.friendly_name || id
    const { last } = mail, again = last?.sent.length === 1, at = new Date(now()).toISOString()
    const notice = { event_id: again ? last.event_id : mail.newestUnreadId, sent: again ? [...last.sent, at] : [at] }
    // Recorded first: a server that stops here leaves one email unsent for two
    // hours, never one sent twice.
    await fleetStore.recordEmailNotice(id, { ...notice, state: 'sending' })
    try { await send({ ...route, agent }) } catch (error) {
      await fleetStore.recordEmailNotice(id, { ...notice, state: 'failed' })
      log?.warn?.(`[hosted-email] the email for ${id} was not sent: ${error?.message || error}`)
      return { ok: false, status: 'failed', reason: `the email was not sent: ${error?.message || error}` }
    }
    await fleetStore.recordEmailNotice(id, { ...notice, state: 'sent' })
    await onSent(id, { web_chat_emailed: [...(row?.metadata?.web_chat_emailed || []), at].slice(-2), web_chat_room_at: null })
    return { ok: true, status: 'sent' }
  }
  async function writing(id, ids) {
    const left = []
    for (const eventId of ids) if (await fleetStore.isUnreadPending(eventId, id)) left.push(eventId)
    await fleetStore.updateAgentMeta(id, { hosted_mail_taken: left.length ? { at: new Date(now()).toISOString(), ids: left } : null })
  }
  return {
    atWork: id => { seen.set(id, now()) },
    // What it took and has not acknowledged. Both look again at what is unread:
    // the same mail can be fetched twice and acknowledged in between.
    async tookMail(id, ids) {
      const before = (await fleetStore.getAgent(id))?.metadata?.hosted_mail_taken?.ids || []
      await writing(id, [...new Set([...before, ...ids])])
    },
    // An acknowledgment of a part is a sign of work, and its time starts again.
    acknowledged: async id => writing(id, (await fleetStore.getAgent(id))?.metadata?.hosted_mail_taken?.ids || []),
    // Messages that arrive together share one email.
    notify(binding, route, options) {
      const id = binding.recipientId
      if (!sending.has(id)) {
        turn = turn.then(() => consider(binding, route, options), () => consider(binding, route, options))
        sending.set(id, turn.finally(() => sending.delete(id)))
      }
      return sending.get(id).then(result => ({ delivered: false, channel: 'email', reason: null, ...result }))
    },
  }
}
