// How a web chat that only an email can start hears that it has mail
// (docs/hosted-events.md, "Email for web chats"). The email names the agent and
// says nothing else. What has been sent is recorded on the unread message it was
// sent for, so reading the mail settles it and there is nothing else to keep.
import { randomUUID } from 'node:crypto'

export const EMAIL_AGAIN_MS = 2 * 60 * 60 * 1000
// A chat that called within this time is at work and sees the mail for itself.
// Starting another run would cut it off.
export const AT_WORK_MS = 5 * 60 * 1000
// Turning this on, or a long outage, must not start every chat that ever left
// something unread.
const RECENT_MS = 24 * 60 * 60 * 1000

// Nothing read since the last email: one more after two hours, then only for
// mail that came after that one.
export function emailDue({ newestUnreadId, last }, now) {
  if (!newestUnreadId) return false
  if (!last) return true
  return now - Date.parse(last.at) >= EMAIL_AGAIN_MS && (last.tries === 1 || newestUnreadId > last.event_id)
}

const header = value => String(value).replace(/[\r\n]+/g, ' ').trim()
export function createEmailNoticeSender({ account, transport, now = Date.now }) {
  return ({ to, agent }) => transport.send({ envelopeFrom: account, to, raw: [
    `From: tlda <${header(account)}>`, `To: ${header(to)}`, `Subject: [tlda] ${header(agent)}`, `Date: ${new Date(now()).toUTCString()}`,
    `Message-ID: <${randomUUID()}@${header(account).split('@').pop()}>`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'You have mail in tlda.'].join('\r\n') })
}

export function createHostedEmailNotice({ fleetStore, send, readableUnread, now = Date.now, log = console }) {
  const sending = new Map(), seen = new Map()
  async function consider(binding, to) {
    const id = binding.recipientId
    if (now() - (seen.get(id) ?? -Infinity) < AT_WORK_MS) return { ok: true, status: 'chat-at-work' }
    const mail = await fleetStore.emailNoticeState(id, new Date(now() - RECENT_MS).toISOString())
    if (!emailDue(mail, now())) return { ok: true, status: mail.last ? 'already-emailed' : 'no-unread-mail' }
    // Mail the chat may not read would start a run that finds nothing.
    if (!await readableUnread(binding)) return { ok: false, reason: 'no-mail-this-chat-can-read' }
    const agent = (await fleetStore.getAgent(id))?.friendly_name || id
    const { last } = mail, again = last?.tries === 1
    const notice = { event_id: again ? last.event_id : mail.newestUnreadId, at: new Date(now()).toISOString(), tries: again ? 2 : 1 }
    // Recorded first: a server that stops here leaves one email unsent for two
    // hours, never one sent twice.
    await fleetStore.recordEmailNotice(id, { ...notice, state: 'sending' })
    try { await send({ to, agent }) } catch (error) {
      await fleetStore.recordEmailNotice(id, { ...notice, state: 'failed' })
      log?.warn?.(`[hosted-email] the email for ${id} was not sent: ${error?.message || error}`)
      return { ok: false, status: 'failed', reason: `the email was not sent: ${error?.message || error}` }
    }
    await fleetStore.recordEmailNotice(id, { ...notice, state: 'sent' })
    return { ok: true, status: 'sent' }
  }
  return {
    atWork: id => { seen.set(id, now()) },
    // Messages that arrive together share one email.
    notify(binding, to) {
      const id = binding.recipientId
      if (!sending.has(id)) sending.set(id, consider(binding, to).finally(() => sending.delete(id)))
      return sending.get(id).then(result => ({ delivered: false, channel: 'email', reason: null, ...result }))
    },
  }
}
