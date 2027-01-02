// These functions run in the browser. The server embeds them in the shell
// or in an isolated transfer page, before Fleet can mint a device identity.
export function postAddressForm(origin, step, value) {
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = origin + '/api/app-address/' + step
  const field = document.createElement('input')
  field.type = 'hidden'
  field.name = 'data'
  field.value = JSON.stringify(value)
  form.append(field)
  document.body.append(form)
  form.submit()
  form.remove()
}

export function receiveAddress(other, path) {
  const nonce = crypto.randomUUID()
  sessionStorage.setItem('tlda:address-request', JSON.stringify({ nonce, until: Date.now() + 120000, path }))
  postAddressForm(other, 'export', { nonce })
}

export async function addressBoot({ primary, origin, returnAt }, start) {
  if (location.origin !== origin) return
  if (window.top !== window) {
    if (returnAt === null || Date.now() < returnAt) return start()
    return
  }
  const route = () => location.pathname + location.search + location.hash
  const warn = text => {
    let notice = document.getElementById('address-notice')
    if (!notice) {
      notice = document.createElement('p')
      notice.id = 'address-notice'
      notice.setAttribute('role', 'alert')
      document.body.prepend(notice)
    }
    notice.textContent = text
  }
  let moving = false
  async function check(starting = false) {
    if (moving) return
    if (returnAt !== null && Date.now() >= returnAt) {
      moving = true
      try {
        // A previously open or cached page may have an old license.
        const response = await fetch('/api/app-address/status', { cache: 'no-store' })
        if (!response.ok) throw new Error()
        const status = await response.json()
        if (!status.returning && status.returnAt === returnAt) {
          moving = false
          setTimeout(() => check(), Math.min(2147483647, Math.max(1000, status.delay)))
          if (!starting) return
        } else {
          const safe = new Event('tlda-before-address-change', { cancelable: true })
          if (!window.dispatchEvent(safe)) {
            moving = false
            warn('There is still work here to save. Finish it before returning to the original address.')
            return
          }
          if (!status.returning) return location.reload()
          const path = new URL(location.href)
          for (const key of ['name', 'token', 'classroomToken']) path.searchParams.delete(key)
          const destination = path.pathname + path.search + path.hash
          if (!localStorage.getItem('tlda:address-import') && !localStorage.getItem('tlda-chat-drafts')) {
            return location.replace(primary + destination)
          }
          return postAddressForm(primary, 'start', { path: destination })
        }
      } catch {
        moving = false
        warn('Your drafts are still on this device. Reconnect to tlda to return to the original address.')
        return
      }
    }
    if (!starting) return
    try {
      if (localStorage.getItem('tlda:address-import') !== primary) return receiveAddress(primary, route())
    } catch {
      warn('This tab cannot save the transfer. Your drafts are still at the original address.')
      return
    }
    return start()
  }
  if (returnAt !== null) {
    const schedule = () => {
      const remaining = returnAt - Date.now()
      if (remaining > 0) setTimeout(schedule, Math.min(remaining, 2147483647))
      else void check()
    }
    if (returnAt > Date.now()) schedule()
    for (const event of ['online', 'pageshow', 'focus']) window.addEventListener(event, () => check())
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void check() })
  }
  return check(true)
}

export function mergeAddressDrafts(current, incoming, original, returning, stamp = 'ts') {
  const result = new Map(Object.entries(current))
  for (const key of new Set([...Object.keys(incoming), ...Object.keys(original)])) {
    const local = result.get(key)
    const other = incoming[key]
    const prior = original[key]
    // The old address retains the original unsent copy. Only remove it
    // when the same draft has since been sent or cleared on the new one.
    if (returning && prior && local?.[stamp] === prior) result.delete(key)
    if (!other) continue
    if (returning && prior && other[stamp] === prior && local?.[stamp] !== prior) continue
    const saved = result.get(key)
    if (stamp === 'updatedAt' && saved && (saved.text !== other.text ||
        saved.baseRevision !== other.baseRevision || saved.undelivered !== other.undelivered)) {
      throw new Error('Independent source edits to ' + other.project + '/' + other.file + ' remain at both addresses.')
    }
    result.set(key, saved && saved.text !== other.text
      ? { text: saved.text + '\n\n' + other.text, ts: Math.max(saved.ts, other.ts) + 1 }
      : other)
  }
  return Object.fromEntries(result)
}

export async function transferAddress({ step, other, returning }, data) {
  if (window.top !== window || window.opener) throw new Error('Open tlda in its own tab.')
  if (step === 'start') return receiveAddress(other, data.path)
  const get = key => localStorage.getItem(key)
  const draftsKey = 'tlda-chat-drafts'
  const baseKey = 'tlda:address-original'
  const recoveryKey = 'tlda:recovery-snapshot:v1'
  const names = [
    'tlda-identity', 'tlda-device-id', 'tlda:appearance', 'tlda-theme', 'tlda-theme-family',
    'tlda-color-scheme', 'tlda-camera-linked', 'tlda:device-pref:mic-suppress-playback',
    'tlda:device-pref:voice-input', 'tlda:device-pref:voice-backend', 'tlda:device-pref:camera',
    'tlda:device-pref:hide-own-picture', 'tlda:device-pref:tailscale-platform-override',
    'tlda-phone-voice-button-mode', 'tlda-semantic-highlight', 'tlda:history-tour-cards',
    'tlda:history-wording', 'tlda:last-reader-project', 'fleet-panel-state', 'fleet-inbox-sort',
    'fleet-hud-expanded',
  ]
  if (step === 'export') {
    const settings = Object.fromEntries(names.map(key => [key, get(key)]).filter(([, value]) => value !== null))
    const recovery = JSON.parse(get(recoveryKey) || 'null')
    if (recovery) {
      recovery.uncertainWrites = []
      recovery.route = null
    }
    return postAddressForm(other, 'import', {
      nonce: data.nonce, settings, recovery, drafts: JSON.parse(get(draftsKey) || '{}'),
      original: returning ? JSON.parse(get(baseKey) || '{}') : {},
    })
  }

  const pending = JSON.parse(sessionStorage.getItem('tlda:address-request') || 'null')
  if (!pending || pending.nonce !== data.nonce || !(pending.until > Date.now())) {
    throw new Error('This tab has no current transfer. Open tlda again to start over.')
  }
  sessionStorage.removeItem('tlda:address-request')
  const target = new URL(pending.path, location.origin)
  if (target.origin !== location.origin || target.username || target.password) throw new Error('Invalid tlda destination.')
  // Multiple tabs may return at the cutoff. The other tab can have one
  // last edit, but an old bookmark must not bring back an already sent draft.
  const repeated = get('tlda:address-import') === other
  const previous = repeated ? JSON.parse(get(baseKey) || '{}') : data.original
  if (repeated && !returning) return location.replace(target.href)
  const identity = get('tlda-identity')
  if (identity && data.settings['tlda-identity'] && identity !== data.settings['tlda-identity']) {
    throw new Error('This browser has different tlda identities at the two addresses. Neither was changed.')
  }
  const writes = new Map()
  for (const key of names) {
    const value = data.settings[key]
    if (!repeated && typeof value === 'string' && (returning || get(key) === null)) writes.set(key, value)
  }
  const source = data.recovery?.sourceDrafts || {}
  if (data.recovery?.version === 1) {
    const local = JSON.parse(get(recoveryKey) || '{}')
    const sourceDrafts = mergeAddressDrafts(local.sourceDrafts || {}, source, previous.source || {}, returning, 'updatedAt')
    if (Object.keys(sourceDrafts).length > 20) throw new Error('The combined drafts exceed the 20-file recovery limit.')
    writes.set(recoveryKey, JSON.stringify({
      version: 1, updatedAt: Date.now(), route: local.route ?? null,
      positions: repeated ? local.positions : { ...local.positions, ...data.recovery.positions },
      sourceDrafts,
      uncertainWrites: local.uncertainWrites || [],
    }))
  }
  const drafts = mergeAddressDrafts(JSON.parse(get(draftsKey) || '{}'), data.drafts, previous.chat || {}, returning)
  if (Object.keys(drafts).length > 50) throw new Error('The combined drafts exceed the 50-draft limit. Both sets are still saved separately.')
  writes.set(draftsKey, JSON.stringify(drafts))
  const versions = (entries, field) => Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, v[field]]))
  writes.set(baseKey, JSON.stringify({ chat: versions(data.drafts, 'ts'), source: versions(source, 'updatedAt') }))
  writes.set('tlda:address-import', other)
  for (const [key, value] of writes) {
    localStorage.setItem(key, value)
    if (get(key) !== value) throw new Error('The browser could not save all the data. The source is unchanged.')
  }
  location.replace(target.href)
}
