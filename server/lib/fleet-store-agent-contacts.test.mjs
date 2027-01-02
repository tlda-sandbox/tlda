import test from 'node:test'
import assert from 'node:assert/strict'
import { FleetStore } from './fleet-store.mjs'

test('Friends counts a reader’s direct messages by New York day and excludes observers, groups and retired agents', async () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  try {
    for (const name of ['reader', 'day', 'recent', 'older', 'observer', 'group', 'retired']) {
      store.upsertAgent({ id: name, friendly_name: name, labels: [], dead: name === 'retired' })
    }
    const send = (to, at) => store.share({ type: 'chat', from: 'reader', to, timestamp: at, text: 'Hi' })
    const today = '2026-11-02T04:30:00.000Z' // still Nov 1 in New York
    // Two messages the same day score log2(3). The pair on consecutive
    // days across the clock change scores 1 + 1/sqrt(2).
    await send('day', '2026-11-01T03:30:00.000Z')
    const direct = await send('day', today)
    store.db.prepare('INSERT INTO recipients (event_id,agent_id,timestamp) VALUES (?,?,?)').run(direct.id, 'observer', today)
    await send('recent', '2026-11-01T04:30:00.000Z')
    await send('recent', today)
    for (let i = 0; i < 6; i++) {
      await send('older', '2026-10-30T18:00:00.000Z')
      await send(['group', 'recent'], today)
      await send('retired', today)
      await send('reader', today)
      await store.share({ type: 'chat', from: 'observer', to: 'reader', text: 'Hi', timestamp: today })
    }
    assert.deepEqual(store.getLatestContactsTo('reader', 'friends').map(c => c.agentId), ['day', 'recent', 'older'])
    for (let i = 0; i < 31; ++i) {
      const id = 'writer-' + i
      store.upsertAgent({ id, friendly_name: id, labels: [] })
      await send(id, new Date(Date.parse(today) + (i + 1) * 86400000).toISOString())
    }
    assert.deepEqual(store.getLatestContactsTo('reader', 'friends').map(c => c.agentId),
      Array.from({ length: 30 }, (_, i) => 'writer-' + (30 - i)))
  } finally { store.close() }
})

test('Roomy uses the launch date without altering any read states, including outside the first 200 events', async () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  try {
    const since = store.getRoomyInbox('reader').since
    const at = ms => new Date(Date.parse(since) + ms).toISOString()
    const send = (from, to, ms) => store.share({ from, to, type: 'chat', timestamp: at(ms), text: 'Hi' })
    const old = await send('before', 'reader', -1)
    const latest = await send('quiet', ['reader', 'other'], 0)
    await send('answered', 'reader', 1)
    await send('reader', ['answered', 'other'], 2)
    await send('seen', 'reader', 1)
    const seen = await send('seen', 'reader', 2)
    store.db.prepare("UPDATE recipients SET read = 1 WHERE event_id = ? AND agent_id = 'reader'").run(seen.id)
    const observer = await send('unrelated', 'other', 3)
    store.db.prepare('INSERT INTO recipients (event_id,agent_id,timestamp) VALUES (?,?,?)').run(observer.id, 'reader', at(3))
    for (let i = 0; i < 205; i++) await send('active', 'reader', 4 + i)
    const result = store.getRoomyInbox('reader')
    assert.deepEqual(result.rows.map(row => row.agentId), ['active', 'quiet'])
    assert.equal(result.rows[1].id, latest.id)
    store.db.prepare("UPDATE recipients SET read = 1 WHERE event_id = ? AND agent_id = 'reader'").run(latest.id)
    assert.deepEqual(store.getRoomyInbox('reader').rows.map(row => row.agentId), ['active'])
    assert.equal(store.db.prepare('SELECT read FROM recipients WHERE event_id = ?').get(old.id).read, 0)
  } finally { store.close() }
})

test('a still unanswered prompt survives the date cutoff and a busy inbox, until the sender resumes', async () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  try {
    const old = new Date(Date.now() - 5 * 86400000).toISOString()
    const prompt = from => store.share({ type: 'terminal_attention', from, to: 'reader', timestamp: old, text: 'May I?' })
    const open = await prompt('waiting')
    const closed = await prompt('answered')
    store.respondToLegacyPrompt(closed.id, 'approved')
    await prompt('working')
    await store.share({ type: 'activity', from: 'working', text: 'I resumed' })
    for (let i = 0; i < 210; i++) await store.chat('reader', ['waiting'], 'How is it going?')
    assert.deepEqual(store.getRoomyInbox('reader').waiting.map(row => row.id), [open.id])
    await store.chat('waiting', ['someone-else'], 'All done')
    assert.deepEqual(store.getRoomyInbox('reader').waiting, [])
  } finally { store.close() }
})

test('contact order uses recent addressed chats beyond the loaded page, independently of activity and read state', async () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  const day = offset => new Date(Date.now() - offset * 86400000).toISOString()
  const older = day(3), recent = day(2), latest = day(1)
  try {
    for (const name of ['reader', 'older', 'recent', 'other']) {
      await store.upsertAgent({ id: `fleet:${name}`, friendly_name: name, labels: [], registered_at: '2026-01-01T00:00:00Z' })
    }
    await store.chat('fleet:older', ['fleet:reader'], 'old contact', {}, older)
    for (let i = 0; i < 205; i++) {
      await store.chat('fleet:recent', ['fleet:reader'], 'recent contact', {}, recent)
    }
    await store.chat('fleet:other', ['fleet:recent'], 'not to reader', {}, latest)
    await store.chat('fleet:other', ['fleet:reader'], 'outside recent window', {}, day(31))
    await store.chat('fleet:reader', ['fleet:reader'], 'self', {}, latest)
    await store.share({ type: 'activity', from: 'fleet:older', to: ['fleet:reader'], text: 'new activity', timestamp: latest })
    store.db.prepare('UPDATE recipients SET read = 1 WHERE agent_id = ?').run('fleet:reader')
    assert.deepEqual(store.getLatestContactsTo('fleet:reader'), [
      { agentId: 'fleet:recent', timestamp: recent },
      { agentId: 'fleet:older', timestamp: older },
    ])
    assert.deepEqual(store.getLatestContactsTo('fleet:other'), [])
  } finally { store.close() }
})

test('contact lookup bounds recipient rows before filtering chats and grouping correspondents', async () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  try {
    const now = Date.now()
    const event = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text) VALUES (?, ?, ?, ?)')
    const recipient = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp) VALUES (?, ?, ?)')
    store.db.transaction(() => {
      for (let i = 0; i < 10002; i++) {
        const timestamp = new Date(now - i * 1000).toISOString()
        const from = i === 0 ? 'fleet:recent' : i === 10001 ? 'fleet:outside-cap' : 'fleet:activity'
        const id = event.run(i === 0 || i === 10001 ? 'chat' : 'activity', timestamp, from, '').lastInsertRowid
        recipient.run(id, 'fleet:reader', timestamp)
      }
    })()
    assert.deepEqual(store.getLatestContactsTo('fleet:reader'), [
      { agentId: 'fleet:recent', timestamp: new Date(now).toISOString() },
    ])
  } finally { store.close() }
})
