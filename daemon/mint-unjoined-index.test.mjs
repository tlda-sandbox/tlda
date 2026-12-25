import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MintStore } from './mint-store.mjs'

test('the never-joined sweep reads its rows without opening their launch recipes', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tlda-mint-unjoined-'))
  const store = new MintStore(path.join(dir, 'mints.sqlite'), { defaultEnvName: 'testing' })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const at = minute => `2026-12-25T00:0${minute}:00.000Z`
  for (const [id, minute] of [['later', 2], ['earlier', 1], ['joined', 1], ['recent', 8]]) {
    store.ensure(id, at(minute))
    store.setFact(id, 'launch_recipe', { cwd: '/work', payload: 'x'.repeat(60_000) })
    store.updateProcessState(id, { tmux_session: id })
  }
  store.markJoined('joined')

  const queries = []
  const prepare = store.db.prepare.bind(store.db)
  store.db.prepare = sql => { queries.push(sql); return prepare(sql) }
  const rows = store.unjoinedOlderThan(at(5))
  assert.deepEqual(rows.map(row => [row.mintId, row.processState]),
    [['earlier', { tmux_session: 'earlier' }], ['later', { tmux_session: 'later' }]])

  // A column added to the query but not the index brings the table read back.
  const plan = prepare(`EXPLAIN QUERY PLAN ${queries[0]}`).all(at(5)).map(step => step.detail)
  assert.equal(plan.length, 1)
  assert.match(plan[0], /USING COVERING INDEX daemon_mints_unjoined/)
})
