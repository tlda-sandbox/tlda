import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CHAT_HISTORY_EVENT_TYPES, FleetStore } from './fleet-store.mjs';

function planDetails(store, stmt, args) {
  return store.db
    .prepare(`EXPLAIN QUERY PLAN ${stmt.source}`)
    .all(...args)
    .map(row => row.detail);
}

test('global subscription-history reads force the timestamp index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-store-plan-'));
  const dbPath = join(dir, 'fleet.db');
  const store = new FleetStore(dbPath, { taskDoc: false });
  try {
    const typeArgs = CHAT_HISTORY_EVENT_TYPES;
    const latest = planDetails(store, store._queryEventsLatest, [...typeArgs, 151]);
    const latestDesc = planDetails(store, store._queryEventsLatestDesc, [...typeArgs, 151]);
    const before = planDetails(store, store._queryEventsBefore, ['2026-07-26T20:30:00.000Z', ...typeArgs, 151]);
    const beforeDesc = planDetails(store, store._queryEventsBeforeDesc, ['2026-07-26T20:30:00.000Z', ...typeArgs, 151]);

    for (const details of [latest, latestDesc, before, beforeDesc]) {
      assert.ok(
        details.some(detail => detail.includes('USING INDEX idx_events_ts')),
        `expected timestamp-index scan, got:\n${details.join('\n')}`,
      );
      assert.ok(
        !details.some(detail => detail.includes('idx_events_type_id')),
        `must not use type/id index for timestamp-ordered global history:\n${details.join('\n')}`,
      );
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('block history keeps sender, recipient and actor reads on ordered agent indexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-block-plan-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  const db = store.db;
  const prepare = db.prepare.bind(db);
  let checked = 0;
  try {
    db.prepare = sql => {
      const stmt = prepare(sql);
      return {
        all(...args) {
          const details = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail);
          for (const index of ['idx_events_from', 'idx_recipients_agent_ts', 'idx_events_agent']) {
            assert.ok(details.some(detail => detail.includes(`USING INDEX ${index} (`)),
              `missing ordered ${index}:\n${details.join('\n')}`);
          }
          assert.ok(!details.some(detail => /idx_events_type(?:_id)?\b/.test(detail)),
            `history must not scan by type:\n${details.join('\n')}`);
          checked++;
          return stmt.all(...args);
        },
      };
    };
    for (const agentIds of [['fleet:a'], ['fleet:a', 'fleet:b']]) {
      for (const from of [null, '2026-07-01T00:00:00.000Z']) {
        const counts = {};
        store.queryChatHistoryBlocks({
          blocks: [{ agentIds, from, to: null }],
          before: from ? '2026-08-01T00:00:00.000Z' : null,
          beforeId: from ? 250 : null,
          limit: 100,
          order: 'desc',
        }, counts);
        assert.equal(counts.chunks, agentIds.length, 'each agent uses its own ordered index range');
      }
    }
    assert.equal(checked, 4);
  } finally {
    db.prepare = prepare;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function oracleQueryChatHistoryBlocks(store, { blocks, before = null, limit = 50, order = 'asc' }) {
  const usable = (blocks || [])
    .filter(b => Array.isArray(b?.agentIds) && b.agentIds.length)
    .filter(b => !before || !b.from || b.from < before)
    .map(b => (before && (!b.to || b.to > before) ? { ...b, to: before } : b));
  if (!usable.length) return [];
  const typePh = CHAT_HISTORY_EVENT_TYPES.map(() => '?').join(',');
  const outer = order === 'desc' ? 'DESC' : 'ASC';
  const compareDesc = (a, b) => (a.timestamp !== b.timestamp ? (a.timestamp > b.timestamp ? -1 : 1) : b.id - a.id);

  // Independent event-first oracle on this small fixture. An event matching
  // several members or arms contributes only once, before the newest-page cut.
  const candidates = new Map();
  for (const block of usable) {
    const idsJson = JSON.stringify([...new Set(block.agentIds)]);
    const range = `${block.to ? ' AND timestamp < ?' : ''}${block.from ? ' AND timestamp >= ?' : ''}`;
    const rangeParams = [];
    if (block.to) rangeParams.push(block.to);
    if (block.from) rangeParams.push(block.from);

    const rows = store.db.prepare(
      `WITH members(id) AS (SELECT value FROM json_each(?))
       SELECT e.id, e.timestamp FROM events e WHERE 1${range} AND (
         (e.type IN (${typePh}) AND (e.from_id IN members OR e.agent_id IN members))
         OR EXISTS (SELECT 1 FROM recipients r WHERE r.event_id = e.id AND r.agent_id IN members))`
    ).all(idsJson, ...rangeParams, ...CHAT_HISTORY_EVENT_TYPES);
    for (const row of rows) {
      candidates.set(row.id, row);
    }
  }

  const picked = [...candidates.values()].sort(compareDesc).slice(0, limit);
  if (!picked.length) return [];
  const pickPh = picked.map(() => '?').join(',');
  const rows = store.db.prepare(
    `SELECT ${store._EVTE} FROM events e
      WHERE e.id IN (${pickPh})
      ORDER BY e.timestamp ${outer}, e.id ${outer}`
  ).all(...picked.map(r => r.id));
  // The recipient arm reads every addressed type; the page drops non-chat rows.
  return FleetStore.hydrateEvents(rows.filter(row => CHAT_HISTORY_EVENT_TYPES.includes(row.type)));
}

test('queryChatHistoryBlocks handles >40,000 agent variables and >200 blocks (>600 UNION arms) with byte-identical results and indexed plans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-block-bounds-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  const db = store.db;
  const prepare = db.prepare.bind(db);
  try {
    const insertEvent = db.prepare(
      'INSERT INTO events (type, timestamp, from_id, text, metadata, task_id, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const insertRecip = db.prepare(
      'INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 0)'
    );

    const seedTx = db.transaction(() => {
      // Seed sender, recipient, and actor events across a wide range of agent indices,
      // including equal-timestamp ties to exercise deterministic (timestamp, id) tie-breaking.
      for (let i = 0; i < 60; i += 1) {
        const ts = `2026-07-${String(10 + Math.floor(i / 3)).padStart(2, '0')}T12:00:${String(i % 20).padStart(2, '0')}.000Z`;
        const agentIdx = i * 240; // spans 0 .. 14,160 across 500-ID chunks and 220 blocks
        if (i % 3 === 0) {
          const info = insertEvent.run('chat', ts, `fleet:agent-${agentIdx}`, `msg-${i}`, null, null, null);
          insertRecip.run(info.lastInsertRowid, 'fleet:outside-recipient', ts);
        } else if (i % 3 === 1) {
          const info = insertEvent.run('chat', ts, 'fleet:outside-sender', `msg-${i}`, null, null, null);
          insertRecip.run(info.lastInsertRowid, `fleet:agent-${agentIdx}`, ts);
        } else {
          insertEvent.run('activity', ts, null, `act-${i}`, null, null, `fleet:agent-${agentIdx}`);
        }
      }
    });
    seedTx();

    // Case 1: Single block with 15,000 agents (45,000 agent bind variables across 3 arms).
    const singleHugeBlock = [{
      agentIds: Array.from({ length: 15_000 }, (_, i) => `fleet:agent-${i}`),
      from: '2026-07-01T00:00:00.000Z',
      to: '2026-08-01T00:00:00.000Z',
    }];

    // Case 2: 220 blocks (= 660 UNION arms, exceeding SQLite's 500 compound-SELECT limit)
    // and 200 agents per block (= 44,000 agent bind variables across blocks, exceeding 32,766).
    const manyBlocks = Array.from({ length: 220 }, (_, b) => ({
      agentIds: Array.from({ length: 200 }, (__, j) => `fleet:agent-${b * 70 + j}`),
      from: b % 2 === 0 ? '2026-07-01T00:00:00.000Z' : '2026-07-12T00:00:00.000Z',
      to: b % 3 === 0 ? '2026-07-28T00:00:00.000Z' : null,
    }));

    for (const blocks of [singleHugeBlock, manyBlocks]) {
      for (const order of ['desc', 'asc']) {
        for (const before of [null, '2026-07-20T00:00:00.000Z']) {
          const expected = oracleQueryChatHistoryBlocks(store, { blocks, before, limit: 25, order });
          assert.ok(expected.length > 0, 'oracle must return seeded rows');

          let candidateBatchCount = 0;
          db.prepare = sql => {
            const stmt = prepare(sql);
            return {
              all(...args) {
                assert.ok(
                  args.length <= 8000,
                  `batch args (${args.length}) exceeded 8000 bind budget`,
                );
                if (sql.includes('UNION')) {
                  const details = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail);
                  for (const index of ['idx_events_from', 'idx_recipients_agent_ts', 'idx_events_agent']) {
                    assert.ok(
                      details.some(detail => detail.includes(`USING INDEX ${index} (`)),
                      `missing ordered ${index}:\n${details.join('\n')}`,
                    );
                  }
                  assert.ok(
                    !details.some(detail => /idx_events_type(?:_id)?\b/.test(detail)),
                    `history must not scan by type:\n${details.join('\n')}`,
                  );
                  candidateBatchCount += 1;
                }
                return stmt.all(...args);
              },
            };
          };

          let actual;
          try {
            actual = store.queryChatHistoryBlocks({ blocks, before, limit: 25, order });
          } finally {
            db.prepare = prepare;
          }

          assert.ok(candidateBatchCount > 1, `expected multi-batch execution, got ${candidateBatchCount}`);
          assert.deepEqual(actual, expected);
        }
      }
    }
  } finally {
    db.prepare = prepare;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queryChatHistory handles >20,000 agents without exceeding SQLite variable limits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-history-agents-bounds-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  const db = store.db;
  try {
    const insertEvent = db.prepare(
      'INSERT INTO events (type, timestamp, from_id, text, metadata, task_id, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const insertRecip = db.prepare(
      'INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 0)'
    );

    const seedTx = db.transaction(() => {
      for (let i = 0; i < 45; i += 1) {
        const ts = `2026-07-${String(10 + Math.floor(i / 2)).padStart(2, '0')}T15:00:${String(i % 15).padStart(2, '0')}.000Z`;
        const agentIdx = i * 480; // spans 0 .. 21,120 across 4,000-ID chunks
        const meta = JSON.stringify({ seq: i });
        if (i % 2 === 0) {
          const info = insertEvent.run('chat', ts, `fleet:flat-${agentIdx}`, `flat-sent-${i}`, meta, null, null);
          insertRecip.run(info.lastInsertRowid, 'fleet:other', ts);
        } else {
          const info = insertEvent.run('chat', ts, 'fleet:other', `flat-recv-${i}`, meta, null, null);
          insertRecip.run(info.lastInsertRowid, `fleet:flat-${agentIdx}`, ts);
        }
      }
    });
    seedTx();

    const agents = Array.from({ length: 22_000 }, (_, i) => `fleet:flat-${i}`);
    // Build the matching minimal agent subset that actually owns seeded events so we can
    // compare against the unchunked single-SQL path in queryChatHistory.
    const activeAgents = Array.from({ length: 45 }, (_, i) => `fleet:flat-${i * 480}`);

    for (const order of ['desc', 'asc']) {
      for (const before of [null, '2026-07-22T00:00:00.000Z']) {
        const expected = store.queryChatHistory({ before, agents: activeAgents, limit: 20, order });
        const actual = store.queryChatHistory({ before, agents, limit: 20, order });
        assert.equal(actual.length, 20);
        assert.deepEqual(actual, expected);
      }
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('each block arm paginates equal timestamps by numeric event ID', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tied-blocks-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const timestamp = '2026-01-01T00:00:00.000Z';
  const add = store.db.prepare('INSERT INTO events (type, timestamp, from_id, agent_id) VALUES (?, ?, ?, ?)');
  const address = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp) VALUES (?, ?, ?)');
  for (let i = 0; i < 15; i++) {
    const id = add.run('chat', timestamp, 'fleet:sender', 'fleet:actor').lastInsertRowid;
    address.run(id, 'fleet:recipient', timestamp);
  }
  const expected = store.db.prepare("SELECT id FROM events WHERE from_id = 'fleet:sender' ORDER BY id DESC").all().map(row => row.id);
  for (const agent of ['fleet:sender', 'fleet:actor', 'fleet:recipient']) {
    const ids = [];
    let last;
    for (let i = 0; i < 5; i++) {
      const page = store.queryChatHistoryBlocks({
        blocks: [{ agentIds: [agent] }], limit: 4, order: 'desc', continuation: true,
        before: last?.timestamp, beforeId: last?.id,
      });
      ids.push(...page.map(row => row.id));
      if (page.length < 4) break;
      last = page.at(-1);
    }
    assert.deepEqual(ids, expected, agent);
  }
});

test('block history stops at a full page, and not one tied row sooner', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-stop-blocks-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const day = i => new Date(Date.parse('2026-01-01') + i * 86400e3).toISOString();
  const add = store.db.prepare('INSERT INTO events (type, timestamp, from_id) VALUES (?, ?, ?)');
  const send = (ts, from) => Number(add.run('chat', ts, from).lastInsertRowid);
  // 300 periods, newest first, each with its own set of agents: the shape a
  // name gets once many agents have carried it. One old message in each.
  const blocks = Array.from({ length: 300 }, (_, i) => ({
    to: i ? day(300 - i) : null, from: day(299 - i), agentIds: ['fleet:now', `fleet:then-${i}`],
  }));
  for (let i = 1; i < 300; i++) send(day(299 - i), `fleet:then-${i}`);
  const newest = Array.from({ length: 5 }, () => send(day(299.5), 'fleet:now')).reverse();

  const counts = {};
  const page = store.queryChatHistoryBlocks({ blocks, limit: 5, order: 'desc' }, counts);
  assert.deepEqual(page.map(row => row.id), newest);
  assert.equal(counts.batches, 1, 'only the newest period is read');

  // A page the newest period cannot fill goes on into older ones.
  const longer = store.queryChatHistoryBlocks({ blocks, limit: 9, order: 'desc' });
  assert.deepEqual(longer.slice(5).map(row => row.timestamp), [298, 297, 296, 295].map(day));

  // A row cursor's end is included, so a later block may still hold a newer
  // row at that same instant.
  const tie = day(400);
  const lower = send(tie, 'fleet:x');
  const higher = send(tie, 'fleet:y');
  const tied = store.queryChatHistoryBlocks({
    blocks: [{ agentIds: ['fleet:x'] }, { agentIds: ['fleet:y'] }],
    before: tie, beforeId: higher + 1, limit: 1, order: 'desc',
  });
  assert.ok(higher > lower);
  assert.deepEqual(tied.map(row => row.id), [higher]);

  // Nor may a block that ends AT the cursor's instant, and so excludes it,
  // hide a later block that includes it.
  const past = store.queryChatHistoryBlocks({
    blocks: [{ agentIds: ['fleet:x'] }, { to: tie, agentIds: ['fleet:z'] }, { agentIds: ['fleet:y'] }],
    before: tie, beforeId: higher + 1, limit: 1, order: 'desc',
  });
  assert.deepEqual(past.map(row => row.id), [higher]);
});

test('a long block shared by several agents is read a slice at a time, newest first', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-block-slices-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const agentIds = ['fleet:s0', 'fleet:s1', 'fleet:s2'];
  const at = hours => new Date(Date.parse('2026-06-01T00:00:00.000Z') + hours * 3600e3).toISOString();
  const insert = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text) VALUES (?, ?, ?, ?)');
  // Two rows an hour for 40 days, so rows fall exactly on every slice's edge.
  const all = [];
  for (let h = 0; h < 960; h++) for (const n of [h, h + 1]) {
    all.push({ timestamp: at(h), id: Number(insert.run('chat', at(h), agentIds[n % 3], 'made up').lastInsertRowid) });
  }
  all.reverse();
  const block = { from: at(-480), to: at(960), agentIds };
  const read = options => store.queryChatHistoryBlocks({ blocks: [block], order: 'desc', ...options }).map(row => row.id);

  // Reading the whole block, for any page, is what ran into the 12 s limit.
  const prepare = store.db.prepare.bind(store.db);
  const bounds = [];
  store.db.prepare = sql => {
    const statement = prepare(sql);
    return { all: (...args) => { bounds.push(...args); return statement.all(...args); } };
  };
  assert.deepEqual(read({ limit: 5 }), all.slice(0, 5).map(row => row.id));
  store.db.prepare = prepare;
  assert.ok(bounds.includes(at(954)), 'the last six hours are read first');
  assert.ok(!bounds.includes(block.from), 'and the rest of the block is not read');

  // Pages that cross slices, and pages that start on one's edge, miss nothing.
  for (const limit of [1, 7, 100, 5000]) {
    for (const start of [null, all[11], all[12], all[13], all[47], all[48], all[500]]) {
      const older = start ? all.filter(row => row.timestamp < start.timestamp || (row.timestamp === start.timestamp && row.id < start.id)) : all;
      assert.deepEqual(read({ limit, before: start?.timestamp, beforeId: start?.id }), older.slice(0, limit).map(row => row.id));
    }
  }
});
