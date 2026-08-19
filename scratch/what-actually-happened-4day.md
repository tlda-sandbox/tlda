# What actually happened — 2026-08-15 to 2026-08-19

**239 commits landed on `main` in four days. 125 of them changed the server or the daemon.**

Everything below is read from the diffs, not from the commit messages. Each entry names the file and
the symbol, so you can disagree with it by reading the code. Sections are areas of the app; entries
inside a section run oldest to newest.

**"No reason recorded" means the commit has no message body at all** — not that it was unjustified.
Fifteen changes to server or daemon behaviour landed that way, and those fifteen are what is written
up here. The other 110 are not in this file yet.

**None of the fifteen below is exclusively about the old sync mechanism, so nothing here is marked
skippable.** Six of them touch `processProjectPush`, `/:name/push`, `sourceManifest` or
`deletedFiles` at all, and every one of those six also touches something that survives the deletion
— Overleaf, replica targets, source bindings, the generic daemon outbox — or, in the case of the
edit-event log removal, is the answer to a question you asked. **When a change was ambiguous I left
it unmarked**, on the grounds that an unmarked entry costs you a few seconds and a wrongly marked one
**Every entry has been judged against the design at `21eebd289`, §2 and §7.** Counts: **3 marked
superseded by the redesign**, **0 marked old-sync-being-deleted**, **0 undecided**, **19 live**.

**Nothing is unmarked merely because nobody looked at it.** The three superseded ones each say in
their body why, so you can disagree with the marking rather than take it. The nineteen live ones were
each checked against §2.4's list of what stops being state and §7's argument that a tree cannot
disagree with itself, and none of them reconciles two descriptions of what a project contains or
special-cases one participant — which is the shape that dissolves.

**The old-sync-being-deleted marker is on nothing, and that is a real result for these fifteen.**
None of them touches the `/push` route, `processProjectPush`, or the `PUT /:name/source/:file`
handler. That marker will do work in the remaining 110, where those live.

---

## Your documents reaching the server

### #1. Linking a project now either works or tells you it failed

**2026-08-15 02:16.** The daemon sends `{ type: 'source-bindings-set', source_bindings: … }` when you
link a project, and the server records them and replies `{ ok: true }`. If that reply does not
arrive, the daemon **unbinds and fails the link**:

```
<project> was not linked: its source binding could not be registered
```

Before, the binding registered on the daemon side and waited for a reconnect to reach the server, so
a project could be linked on one side and unknown on the other. `bin/fleet-daemon.mjs`,
`server/unified-server.mjs`. No reason recorded. `2f6d4b90b`, `sync-control-plane-build`

### #2. When an agent edits your paper, the record now says which instructions it was running

**2026-08-15 17:17.** New `configuredAgentPreambleRef(agent)` reads `agent.metadata.chatPreamble` and
threads a `preambleRef` — document and version — through source edit activity. Nothing was carried
there before. No reason recorded. `594688d9c`, `manual-preamble-wire`

### #3. An Overleaf edit now reaches the copy on your machine  *(superseded by the sync redesign — skip)*

**2026-08-15 21:20.** Replica targets are now retained across an external pull, so the linked
checkout gets a **pending** source-update command. Before, an external pull told nobody — the test
covering it is called `a-remote-pull-tells-nobody-test.mjs`. Adds `setSourceBindingTargetProvider` to
`server/routes/projects.mjs`, changes five lines of `server/lib/overleaf-sync.mjs`, and adds a
262-line repair script `bin/repair-source-replica-target.mjs`. No reason recorded. `f450b989e`, `claude-bregman-sync-owner`

**Why it is marked skip:** you retired this one yourself at 03:20 — *"irrelevant, given redesign — since overleaf is just a daemon."* In the new design every participant receives a revision through one path, so there is no Overleaf-shaped case left to tell anyone about.

### #4. Files your paper does not reference are synced as part of it again  *(superseded by the sync redesign — skip)*

**2026-08-17 14:58, reverted 22:59 the same night. The reverted version is what runs.**

You said this to `bhief-of-staff` that morning:

> **04:32:51** — since there's usually a ton of junk in my colaborator's git repos most of which
> should either not be there or be blob versioned
>
> **04:33:27** — wait what?
>
> **04:33:45** — **dude no. it's the transitive closure of the document roots**
>
> **04:33:46** — **that's it**

At **14:58** `doc-sync-pm` built exactly that: the daemon's manifest became the transitive closure of
the document roots, and a path that left the closure was **deleted** rather than left declared
forever (`daemon/source-sync.mjs`, `shared/tex-deps.mjs`). `22fb6182b`

At **22:59** `bhief-of-staff` reverted it — the same agent you had said it to, eight hours later,
with **no message body at all**. `e9c3ba890`

What runs today is the reverted behaviour: the daemon re-declares whatever the server said it owned,
so a file no document `\input{}`s stays in the manifest and keeps being declared. On `main` now,
`bin/source-manifest-contract-test.mjs:273` asserts *"daemon sourceManifest must preserve inherited
ownership"*, and `shared/tex-deps.mjs` is 6,129 bytes where the closure version was 7,183. That
declaration mechanism is how a 240 KB `.bak-before-deletion.tex` stayed project source for eleven
days.

**Whether the revert was right is the one thing the repository cannot tell you.** It records no
reason, so there is no way to know what problem, if any, it was solving.

**Why it is marked skip:** you flagged this one yourself. The design makes the argument moot — §7.1
calls a manifest beside the bytes *"two representations of one fact"* and §7.2 that *"a tree cannot
disagree with itself."* Once the tree **is** the list, a file nobody references cannot be declared at
all, so neither the change nor its revert has anything left to decide.

---

## Overleaf

### #5. A file deleted in Overleaf now disappears from your project on any check, not just the first  *(superseded by the sync redesign — skip)*

**2026-08-15 01:44.** `server/lib/overleaf-sync.mjs` replaces `missingRemoteSourcePaths(…)` with
`completeRemoteDeletedPaths(deletedPaths, previousManifest, remoteManifest)`, which unions the
remote's git removals with paths in the prior authority that are already absent upstream. Before,
that second kind was reconciled only on the **initial** snapshot and an ordinary poll left them in
place. The test renamed from *"initial remote snapshot explicitly deletes prior source absent
upstream"* to *"ordinary remote poll deletes both git removals and prior-authority files already
absent upstream."* No reason recorded. `0488cbac8`, `sync-control-plane-build`

**Why it is marked skip:** this works by comparing `previousManifest` against `remoteManifest`, and the design deletes both — §2.4 names `previousManifest`, `remoteBaseline` and `nonRemotePaths` in `overleaf-sync.mjs` as per-remote bookkeeping that stops being state. Deletion becomes a path being absent from the tree, so there is nothing left to reconcile.

---

## Agents: waking, dying, and being found

### #6. Deleting an agent now also removes how the fleet reaches it, and waking one asks that first

**2026-08-15 01:48.** Three changes in one commit.

`server/lib/fleet-store.mjs` — `_deleteAgentDaemonRoute` and `_deleteAgent` now run inside one
`db.transaction`, so an agent and its route go together.

`server/unified-server.mjs` — reanimate gained an owner-route lookup, preferring it over the agent
row's projected fields:

```js
const daemonKey = ownerRoute?.daemon_key || before.daemon_key
  || (before.machine_id && before.env_name ? daemonAddress(before.machine_id, before.env_name) : null)
```

`agent-launch/tmux.mjs` — stopped treating `MCP startup interrupted` or `MCP startup cancelled` in
stdout as a failed prompt delivery, because a resumed Codex pane contains the previous process's
transcript. The paste-marker check became the only authority for whether delivery worked.

No reason recorded. `4979c5108`, `lifecycle-reanimate-owner`

### #7. An agent that fails to wake is now always marked dead

**2026-08-15 03:24.** Before, reanimate marked an agent dead on wake failure **only if it had no
daemon route** — holding a route kept it out of the dead state:

```js
const currentRoute = await fleetStore.getAgentDaemonRoute?.(before.id)
if (!currentRoute) { await fleetStore.markDead(before.id); … }
```

Now `markDead`, `markAgentNotAlive` and `broadcastState` run unconditionally.
`server/unified-server.mjs`. No reason recorded. `37bf5ad3b`, `lifecycle-reanimate-owner`

### #8. Waking an agent no longer falls back to its machine name, so some can no longer be woken

**2026-08-15 04:28**, six hours after the lookup above was added. The expression became:

```js
const daemonKey = ownerRoute?.daemon_key || null
```

Still current at `server/unified-server.mjs:1118`. An agent with no owner route but carrying a
`daemon_key`, or a `machine_id` and `env_name`, was reanimatable through those and is not now.
No reason recorded. `4c2b7fd60`, `lifecycle-reanimate-owner`

### #9. A machine can now report which of its agents are gone, so they can be cleared out

**2026-08-15 18:18.** The daemon protocol gains `agent-liveness-snapshot`, carrying
`running_agent_ids`, `absent_agent_ids`, `snapshot_complete`, `daemon_boot_id`, `report_seq` and
`report_reason`. An agent a daemon reports absent in a sequenced, authoritative snapshot can be
retired. Adds 16 lines to `server/lib/fleet-store.mjs` and a new method to the RPC allowlist in
`server/lib/fleet-store-methods.mjs`. No reason recorded. `702fb7e2a`, `fleet-ops-manager`

---

## Message delivery

### #10. When an agent is woken because a notification failed, the log now says so

**2026-08-15 01:50.** New `observeNotificationFailure` hook: `daemon/wake-core.mjs` calls it when a
wake carries `params.notification_failure`, and `bin/fleet-daemon.mjs` supplies one that logs

```
wake fallback for <agent> after notification failure: channel=… reason=… deadline_ms=…
```

Before, that path produced no record at all. No reason recorded. `6a6545ed4`, `fleet-delivery-owner`

### #11. Messages you type in a terminal are still recognised as coming from one

**2026-08-15 02:26.** One production line, in `mcp-server/fleet-tools.mjs`:

```diff
-  if (data.metadata?.source === 'terminal') return;
+  if (data.metadata?.via === 'terminal') return;
```

This is the consumer half of splitting `metadata.source` into `via` and `source`. **Without it the
check would have kept compiling, kept running, and silently stopped matching anything.** The rest of
the commit is tests, including a two-writer interleave over the daemon wire. No reason recorded.
`c2cc1564f`, `classroom-demo-student`

### #12. A message that fails for a temporary reason now retries forever

**2026-08-15 04:45.** `daemon/delivery-runtime.mjs`, `handleError()`. Before, every failure went
through `outbox.markError(id, err, { deadLetterEligible: permanent })`, and `daemon/outbox.mjs:118`
dead-letters a row once `attempts >= maxAttempts` **if it is eligible**. After:

```js
if (permanent) { this.outbox.deadLetter(outboxId, …); … return }
this.outbox.markError(outboxId, …, { deadLetterEligible: false })
```

A permanent failure now dies at once instead of after N attempts — and **every non-permanent failure
is marked ineligible, so the attempt cap never ends it.** Still current at
`daemon/delivery-runtime.mjs:157`. No reason recorded. `dedc9cf72`, `sync-control-plane-build`

---

## Bots

### #13. A bot's start-up settings became fixable, but not while it was running

**2026-08-15 01:52.** `cli/tlda.mjs` gains `repairExistingBot` / `repair_existing_bot` (+46 lines),
mapped to `replace_launch_recipe` in `daemon/mint-core.mjs`. With it set, the recipe is written
through `store.updateLaunchRecipe(id, …)` rather than `store.setFact(id, 'launch_recipe', …)`, and
the mint throws:

```
mint <id> bot recipe repair refused: existing harness process is still live
```

No reason recorded. `298ff6617`, `fleet-ops-manager`

### #14. Two and a half hours later, bot start-up settings stopped being fixable again

**2026-08-15 04:28.** The parameter, the `updateLaunchRecipe` branch and the live-process refusal all
go. The mint always calls `store.setFact(id, 'launch_recipe', …)` and **always reuses a live existing
process**. Across the four days the net change is nothing, plus a guard that existed for two and a
half hours of it. No reason recorded. `0b01a218e`, `fleet-ops-manager`

---

## What the app shows about a document being edited

### #15. The record of who edited what stopped being re-read from the start every time

**2026-08-17 16:05.** `server/lib/edit-events.mjs` gained tailing from a saved offset instead of a
full read on every call. The server's own lag profiler had measured that read at

```
[event-loop-lag] max=809.5ms
[lag-profiler]   548ms stall :: 254.6ms readFileSync | 219.8ms map/JSON.parse
```

That measurement is quoted from the commit — I did not re-measure it, and the code it measured no
longer exists. `0fffd2e14`, `bhief-of-staff`

### #16. The “who is editing this” line stopped reading the whole history once a second

**2026-08-17 16:43.** `/:name/source-activity` had answered with
`readEditEvents(name, { limit: Infinity })` — a full synchronous read and `JSON.parse` of an
append-only log, on the main thread, **once per second per open source file**, to render one line of
text. It was replaced by `lastSourceFileChange()`: one row via `ORDER BY id DESC LIMIT 1` over a new
partial index. `1cda18c10`, `bhief-of-staff`

### #17. The duplicate copy of every edit was deleted

**2026-08-17 16:55.** The daemon already tailed each session JSONL and the server stored every
activity with `fleetStore.share(activity)`. Two lines later, the same activity was written back out
to **another JSONL**, storing `fleet_activity_event_id` — the primary key of the row it was
duplicating — beside the duplicate. `server/lib/edit-events.mjs` and
`server/lib/edit-activity-projector.mjs` are deleted, and neither is on `main`. `4fc9005f0`, `bhief-of-staff`

### #18. A check now catches anyone building that duplicate again

**2026-08-17 17:14.** `bin/no-second-ingester-test.mjs`, present on `main` and wired into
`npm run lint`. A second guard added in the same commit, `bin/sync-io-guard.mjs`, was deleted 25
minutes later as blind: it patched `fs` on the namespace object, which an ESM named import never
sees. `4117363f0`, `bhief-of-staff`

### #19. The count of calls that freeze the server gained one — and deploying never checks it

**2026-08-17 17:22.** `bin/sync-on-event-loop-guard.mjs` now budgets
`server/lib/source-room-daemon.mjs: 1`, for a `spawnSync` added on 2026-08-12. The budget on `main`
totals nineteen synchronous calls across six server files.

**That guard runs in `npm run lint`. `scripts/live-deploy.mjs` — the wrapper that puts code on your
box — runs only `npm run build`.** `.github/workflows/release.yml` runs both. So the check exists,
is correct, and nothing on the path that ships invokes it. `65ffe50c4`, `bhief-of-staff`

### #20. The “who is editing this” line stopped asking the server at all

**2026-08-17 22:13.** `BuildProgressPill` derives it from delivered events
(`src/pills/source-activity-from-events.ts`) instead of polling. No client calls
`/:name/source-activity` on `main`, and the route is gone. `879173af6`, `bhief-of-staff`

### #21. Left behind: a lookup nobody uses, still costing every save

`lastSourceFileChange()` still exists at `server/lib/fleet-store.mjs:5256`, with an SQL comment at
`:487` saying the index serves it — and **nothing calls it.** It is not in the
`fleet-store-methods.mjs` RPC allowlist either, so it is not reachable indirectly. Its partial index
is still maintained on every write for a query nobody runs.

---

## Chat

### #22. An image in chat no longer breaks when the app does not expand it, and old messages still work

**2026-08-15 03:40.** An image attachment in a chat message used to be written into the text as
`![alt]({{att:N}})`. It is now written as `![alt](image#N)` — `shared/message-processing.mjs`,
`detectAttachments()`.

The reason it matters is what the two do when expansion does **not** happen. `{{att:N}}` is not a
valid URL, so `marked` renders `<img src="{{att:N}}">`, DOMPurify strips the invalid `src`, and you
get a broken-image icon. `image#N` is a valid relative reference and survives sanitising.

`src/fleet/chat-render.mjs` accepts **both** forms, so messages already stored with the old
placeholder still render:

```js
processed.replace(/!\[([^\]]*)\]\((?:image#(\d+)|\{\{att:(\d+)\}\})\)/g,
  (match, alt, imageIdx, legacyIdx) => { const idx = imageIdx ?? legacyIdx; … })
```

The same commit removes a duplicate: `renderChatLine` carried its own copy of the expansion, and
both now call one new `resolveMarkdownImages(text, inlineAttachments)`.

**This one reached this report through a test path** — it changes `shared/` and `src/`, and appears
among the server changes only because it added `server/lib/short-image-reference-wire.test.mjs`.
No reason recorded. `15c442a04`, `version-mapping-current`
