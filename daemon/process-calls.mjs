// Calls between two processes of the daemon, over one message channel.
//
// Each side offers named operations and calls the other's. Arguments and
// results are copied, with two things kept:
//
//  - A function in an argument or a result stays where it is; the other side
//    gets one that calls it. One passed as an argument works until the call it
//    was passed to has settled. One that was returned works once, and is kept
//    until then or until the other side has no more use for it.
//  - The place a call came from. A function called back runs on its own side in
//    the async context it was made in, and a call made from inside it names the
//    call it belongs to, which runs it in that call's context on the other
//    side. So an operation that holds a lock while it has the other side do
//    something does not wait for itself when that something calls back in.
//
// A call is never repeated. When the channel ends, calls under way fail with
// ERR_PROCESS_GONE and `outcomeUnknown`; later ones fail without having been
// sent.
import { AsyncLocalStorage } from 'node:async_hooks'

const FUNCTION = '__call_function__'

const plain = value => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

function encodeError(error) {
  if (!(error instanceof Error)) return { message: String(error) }
  const fields = {}
  for (const key of Object.keys(error)) {
    const value = error[key]
    if (typeof value === 'function' || typeof value === 'symbol') continue
    try { structuredClone(value); fields[key] = value } catch { /* not data */ }
  }
  return { ...fields, name: error.name, message: error.message, stack: error.stack }
}

function decodeError({ name, message, stack, ...fields }) {
  const error = new Error(message)
  if (name) Object.defineProperty(error, 'name', { value: name, configurable: true, writable: true })
  return Object.assign(error, fields, stack ? { stack } : {})
}

export function createCallLink({ post, operations = {}, name = 'the other process' }) {
  // The id of the other side's call this code runs inside. Of this channel
  // only: the same number on another one, or on the one before it, is another call.
  const within = new AsyncLocalStorage()
  let nextId = 0
  let gone = null
  const pending = new Map() // id -> { resolve, reject, context, functions }
  const functions = new Map() // id -> { run, once }
  // A returned function that nobody there can call any more is let go here.
  const unused = new FinalizationRegistry(id => {
    if (!gone) try { post({ unused: id }) } catch { /* the channel has ended; end() lets go of all */ }
  })

  function encode(value, made, once) {
    if (typeof value === 'function') {
      const id = ++nextId
      functions.set(id, { run: value, once })
      made.push(id)
      return { [FUNCTION]: id }
    }
    if (Array.isArray(value)) return value.map(item => encode(item, made, once))
    if (plain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item, made, once)]))
    return value
  }
  function decode(value, returned) {
    if (Array.isArray(value)) return value.map(item => decode(item, returned))
    if (!plain(value)) return value
    if (Object.hasOwn(value, FUNCTION)) {
      const id = value[FUNCTION]
      const run = (...args) => send({ fn: id }, args)
      if (returned) unused.register(run, id)
      return run
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item, returned)]))
  }

  function unavailable(sent) {
    const error = new Error(`${name} ${gone.reason}, observed ${gone.at}. ${sent
      ? 'The call had been sent; whether it was carried out is unknown, and it was not repeated.'
      : 'The call was not sent.'}`)
    return Object.assign(error, { code: 'ERR_PROCESS_GONE', outcomeUnknown: sent })
  }

  function send(target, args) {
    if (gone) return Promise.reject(unavailable(false))
    return new Promise((resolve, reject) => {
      const id = ++nextId
      const made = []
      const encoded = args.map(arg => encode(arg, made, false))
      // Snapshot of the caller's context, for what the other side calls back.
      pending.set(id, { resolve, reject, functions: made, context: AsyncLocalStorage.snapshot() })
      try { post({ call: id, ...target, args: encoded, within: within.getStore() ?? null }) } catch (error) {
        settle(id)
        reject(Object.assign(error, { outcomeUnknown: false }))
      }
    })
  }
  function settle(id) {
    const call = pending.get(id)
    pending.delete(id)
    for (const fn of call?.functions || []) functions.delete(fn)
    return call
  }

  async function answer({ call, op, fn, args, within: inside }) {
    // A call from inside one of ours runs where that one was made.
    const context = pending.get(inside)?.context || (run => run())
    let reply
    try {
      const held = fn === undefined ? null : functions.get(fn)
      if (held?.once) functions.delete(fn)
      const run = fn === undefined ? operations[op] : held?.run
      if (typeof run !== 'function') throw new Error(fn === undefined ? `no operation named ${op}` : 'a function of a call that has ended was called')
      const result = await context(() => within.run(call, () => run(...args.map(arg => decode(arg, false)))))
      reply = { reply: call, ok: true, result: encode(result, [], true) }
    } catch (error) { reply = { reply: call, ok: false, error: encodeError(error) } }
    if (gone) return
    try { post(reply) } catch (error) {
      // A result that cannot be copied is still an answer the caller waits for.
      try { post({ reply: call, ok: false, error: encodeError(error) }) } catch { /* the channel has ended; end() reports it */ }
    }
  }

  return {
    call: (op, ...args) => send({ op }, args),
    receive(message) {
      if (message?.call !== undefined) { void answer(message); return true }
      if (message?.unused !== undefined) { functions.delete(message.unused); return true }
      if (message?.reply === undefined) return false
      const call = settle(message.reply)
      if (!call) return true
      if (message.ok) call.resolve(decode(message.result, true))
      else call.reject(decodeError(message.error))
      return true
    },
    end(reason = 'has ended') {
      if (gone) return
      gone = { reason, at: new Date().toISOString() }
      functions.clear()
      for (const id of [...pending.keys()]) settle(id).reject(unavailable(true))
    },
    get underWay() { return pending.size },
    /** Functions of this side that the other may still call. */
    get lent() { return functions.size },
  }
}
