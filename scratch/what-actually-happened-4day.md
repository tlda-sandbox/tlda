# What actually happened — 2026-08-15 to 2026-08-19

**239 commits landed on `main` in four days. 125 of them changed the server or the daemon.**

Everything below is read from the diffs, not from the commit messages. Each entry names the file and
the symbol, so you can disagree with it by reading the code. Sections are areas of the app; entries
inside a section run oldest to newest.

**"No reason recorded" means the commit has no message body at all** — not that it was unjustified.
Fifteen changes to server or daemon behaviour landed that way, and those fifteen are what is written
up here. The other 110 are not in this file yet.

**Two marks, and they answer different questions.** The first — `[survives]` or `[gone]` — is
about **the change this entry describes**: is it still in the running code. The second, where it
appears, is `strip-old-sync`'s ruling on **the old sync machinery the entry touches**: `trashed`
means that machinery is gone from `main` and you can skip the entry. **So `[survives] [old sync —
trashed]` is not a contradiction**: the fix is still there, and the bad behaviour it removed is not.

**`[gone]` on a heading means the change is not in the running code** — either a later commit undid
it, or the file it changed was deleted. The entry says which sha did it. **Nothing is marked for
looking unimportant**, and an entry I could not establish says so in its own words rather than
carrying a mark.

---

## Your documents reaching the server

### #1 [survives] [old sync — useful and retained] Linking a project now either works or tells you it failed

**2026-08-15 02:16.** The daemon sends `{ type: 'source-bindings-set', source_bindings: … }` when you
link a project, and the server records them and replies `{ ok: true }`. If that reply does not
arrive, the daemon **unbinds and fails the link**:

```
<project> was not linked: its source binding could not be registered
```

Before, the binding registered on the daemon side and waited for a reconnect to reach the server, so
a project could be linked on one side and unknown on the other. `bin/fleet-daemon.mjs`,
`server/unified-server.mjs`. No reason recorded. `2f6d4b90b`, `sync-control-plane-build`

### #2 [survives] When an agent edits your paper, the record now says which instructions it was running

**2026-08-15 17:17.** New `configuredAgentPreambleRef(agent)` reads `agent.metadata.chatPreamble` and
threads a `preambleRef` — document and version — through source edit activity. Nothing was carried
there before. No reason recorded. `594688d9c`, `manual-preamble-wire`

### #3 [survives] [old sync — useful and retained] An Overleaf edit now reaches the copy on your machine

**2026-08-15 21:20.** Replica targets are now retained across an external pull, so the copy of the
project on a linked machine gets a **pending** source-update command. Before, an edit that arrived
from Overleaf updated the server and told nobody — the test covering it is called
`a-remote-pull-tells-nobody-test.mjs`.

Adds `setSourceBindingTargetProvider` to `server/routes/projects.mjs`, changes five lines of
`server/lib/overleaf-sync.mjs`, and adds a 262-line repair script
`bin/repair-source-replica-target.mjs`. No reason recorded. `f450b989e`, `claude-bregman-sync-owner`

### #3b [survives] [old sync — erroneously retained] A one-off repair script from that fix is still in the tree, and nothing runs it

**Ruled by `strip-old-sync`, 2026-08-19.** The same change that made an Overleaf edit reach your
machine also added `bin/repair-source-replica-target.mjs` — 262 lines, executable, still in `main`'s
tree four days later.

**Nothing invokes it.** Its only other mention in production is a comment at
`server/lib/overleaf-sync.mjs:492`. It was a one-off repair for a bug that was fixed at the same
time.

**It is listed separately from #3 on purpose:** #3's own change is live and the strip builds on it,
so a single mark on that entry would tell you the wrong thing about this half. `f450b989e`,
`claude-bregman-sync-owner`

### #4 [gone] [old sync — trashed] Files your paper does not reference are synced as part of it again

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

At **14:58** `doc-sync-pm` built exactly that: the daemon's file list became the transitive closure
of the document roots, and a path that left the closure was **deleted** rather than left declared
forever (`daemon/source-sync.mjs`, `shared/tex-deps.mjs`). `22fb6182b`

At **22:59** `bhief-of-staff` reverted it — the same agent you had said it to, eight hours later,
with **no message body at all**. `e9c3ba890`

What runs today is the reverted behaviour: the daemon re-declares whatever the server said it owned,
so a file no document `\input{}`s stays on the list and keeps being sent. On `main` now,
`bin/source-manifest-contract-test.mjs:273` asserts *"daemon sourceManifest must preserve inherited
ownership"*, and `shared/tex-deps.mjs` is 6,129 bytes where the closure version was 7,183. That
mechanism is how a 240 KB `.bak-before-deletion.tex` stayed part of a project for eleven days.

**Marked `[gone]`: `e9c3ba890` undid it the same night, and the reverted behaviour is what runs.**

**Whether the revert was right is the one thing the repository cannot tell you.** It records no
reason, so there is no way to know what problem, if any, it was solving.

## Overleaf

### #5 [survives] [old sync — useful and retained] A file deleted in Overleaf now disappears from your project on any check, not just the first

**2026-08-15 01:44.** `server/lib/overleaf-sync.mjs` replaces `missingRemoteSourcePaths(…)` with
`completeRemoteDeletedPaths(deletedPaths, previousManifest, remoteManifest)`, which combines the
files git says were removed with files the project still claims that are already gone from Overleaf.

Before, that second kind was only reconciled on the **first** snapshot of a remote; an ordinary
check left them in place. The test renamed from *"initial remote snapshot explicitly deletes prior
source absent upstream"* to *"ordinary remote poll deletes both git removals and prior-authority
files already absent upstream."* No reason recorded. `0488cbac8`, `sync-control-plane-build`

---

## Agents: waking, dying, and being found

### #6 [survives] Deleting an agent now also removes how the fleet reaches it, and waking one asks that first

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

### #7 [survives] An agent that fails to wake is now always marked dead

**2026-08-15 03:24.** Before, reanimate marked an agent dead on wake failure **only if it had no
daemon route** — holding a route kept it out of the dead state:

```js
const currentRoute = await fleetStore.getAgentDaemonRoute?.(before.id)
if (!currentRoute) { await fleetStore.markDead(before.id); … }
```

Now `markDead`, `markAgentNotAlive` and `broadcastState` run unconditionally.
`server/unified-server.mjs`. No reason recorded. `37bf5ad3b`, `lifecycle-reanimate-owner`

### #8 [survives] Waking an agent no longer falls back to its machine name, so some can no longer be woken

**2026-08-15 04:28**, six hours after the lookup above was added. The expression became:

```js
const daemonKey = ownerRoute?.daemon_key || null
```

Still current at `server/unified-server.mjs:1118`. An agent with no owner route but carrying a
`daemon_key`, or a `machine_id` and `env_name`, was reanimatable through those and is not now.
No reason recorded. `4c2b7fd60`, `lifecycle-reanimate-owner`

### #9 [survives] A machine can now report which of its agents are gone, so they can be cleared out

**2026-08-15 18:18.** The daemon protocol gains `agent-liveness-snapshot`, carrying
`running_agent_ids`, `absent_agent_ids`, `snapshot_complete`, `daemon_boot_id`, `report_seq` and
`report_reason`. An agent a daemon reports absent in a sequenced, authoritative snapshot can be
retired. Adds 16 lines to `server/lib/fleet-store.mjs` and a new method to the RPC allowlist in
`server/lib/fleet-store-methods.mjs`. No reason recorded. `702fb7e2a`, `fleet-ops-manager`

---

## Message delivery

### #10 [survives] When an agent is woken because a notification failed, the log now says so

**2026-08-15 01:50.** New `observeNotificationFailure` hook: `daemon/wake-core.mjs` calls it when a
wake carries `params.notification_failure`, and `bin/fleet-daemon.mjs` supplies one that logs

```
wake fallback for <agent> after notification failure: channel=… reason=… deadline_ms=…
```

Before, that path produced no record at all. No reason recorded. `6a6545ed4`, `fleet-delivery-owner`

### #11 [survives] Messages you type in a terminal are still recognised as coming from one

**2026-08-15 02:26.** One production line, in `mcp-server/fleet-tools.mjs`:

```diff
-  if (data.metadata?.source === 'terminal') return;
+  if (data.metadata?.via === 'terminal') return;
```

This is the consumer half of splitting `metadata.source` into `via` and `source`. **Without it the
check would have kept compiling, kept running, and silently stopped matching anything.** The rest of
the commit is tests, including a two-writer interleave over the daemon wire. No reason recorded.
`c2cc1564f`, `classroom-demo-student`

### #12 [survives] A message that fails for a temporary reason now retries forever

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

### #13 [gone] A bot's start-up settings became fixable, but not while it was running

**2026-08-15 01:52.** `cli/tlda.mjs` gains `repairExistingBot` / `repair_existing_bot` (+46 lines),
mapped to `replace_launch_recipe` in `daemon/mint-core.mjs`. With it set, the recipe is written
through `store.updateLaunchRecipe(id, …)` rather than `store.setFact(id, 'launch_recipe', …)`, and
the mint throws:

```
mint <id> bot recipe repair refused: existing harness process is still live
```

**Marked `[gone]`: `0b01a218e` removed all of it two and a half hours later.**

No reason recorded. `298ff6617`, `fleet-ops-manager`

### #14 [survives] Two and a half hours later, bot start-up settings stopped being fixable again

**2026-08-15 04:28.** The parameter, the `updateLaunchRecipe` branch and the live-process refusal all
go. The mint always calls `store.setFact(id, 'launch_recipe', …)` and **always reuses a live existing
process**. Across the four days the net change is nothing, plus a guard that existed for two and a
half hours of it. No reason recorded. `0b01a218e`, `fleet-ops-manager`

---

## What the app shows about a document being edited

### #15 [gone] The record of who edited what stopped being re-read from the start every time

**2026-08-17 16:05.** `server/lib/edit-events.mjs` gained tailing from a saved offset instead of a
full read on every call. The server's own lag profiler had measured that read at

```
[event-loop-lag] max=809.5ms
[lag-profiler]   548ms stall :: 254.6ms readFileSync | 219.8ms map/JSON.parse
```

That measurement is quoted from the commit — I did not re-measure it, and the code it measured no
longer exists.

**Marked `[gone]`: `4fc9005f0` deleted `server/lib/edit-events.mjs` outright three hours later, so the
tailing it added went with the file.** `0fffd2e14`, `bhief-of-staff`

### #16 [gone] The “who is editing this” line stopped reading the whole history once a second

**2026-08-17 16:43.** `/:name/source-activity` had answered with
`readEditEvents(name, { limit: Infinity })` — a full synchronous read and `JSON.parse` of an
append-only log, on the main thread, **once per second per open source file**, to render one line of
text. It was replaced by `lastSourceFileChange()`: one row via `ORDER BY id DESC LIMIT 1` over a new
partial index. `1cda18c10`, `bhief-of-staff`

### #17 [survives] The duplicate copy of every edit was deleted

**2026-08-17 16:55.** The daemon already tailed each session JSONL and the server stored every
activity with `fleetStore.share(activity)`. Two lines later, the same activity was written back out
to **another JSONL**, storing `fleet_activity_event_id` — the primary key of the row it was
duplicating — beside the duplicate. `server/lib/edit-events.mjs` and
`server/lib/edit-activity-projector.mjs` are deleted, and neither is on `main`. `4fc9005f0`, `bhief-of-staff`

### #18 [gone] A check now catches anyone building that duplicate again

**2026-08-17 17:14.** `bin/no-second-ingester-test.mjs`, present on `main` and wired into
`npm run lint`. A second guard added in the same commit, `bin/sync-io-guard.mjs`, was deleted 25
minutes later as blind: it patched `fs` on the namespace object, which an ESM named import never
sees. `4117363f0`, `bhief-of-staff`

### #19 [survives] The count of calls that freeze the server gained one — and deploying never checks it

**2026-08-17 17:22.** `bin/sync-on-event-loop-guard.mjs` now budgets
`server/lib/source-room-daemon.mjs: 1`, for a `spawnSync` added on 2026-08-12. The budget on `main`
totals nineteen synchronous calls across six server files.

**That guard runs in `npm run lint`. `scripts/live-deploy.mjs` — the wrapper that puts code on your
box — runs only `npm run build`.** `.github/workflows/release.yml` runs both. So the check exists,
is correct, and nothing on the path that ships invokes it. `65ffe50c4`, `bhief-of-staff`

### #20 [survives] The “who is editing this” line stopped asking the server at all

**2026-08-17 22:13.** `BuildProgressPill` derives it from delivered events
(`src/pills/source-activity-from-events.ts`) instead of polling. No client calls
`/:name/source-activity` on `main`, and the route is gone. `879173af6`, `bhief-of-staff`

### #21 [gone] Left behind: a lookup nobody uses, still costing every save

`lastSourceFileChange()` still exists at `server/lib/fleet-store.mjs:5256`, with an SQL comment at
`:487` saying the index serves it — and **nothing calls it.** It is not in the
`fleet-store-methods.mjs` RPC allowlist either, so it is not reachable indirectly. Its partial index
is still maintained on every write for a query nobody runs.

---

## Chat

### #22 [survives] An image in chat no longer breaks when the app does not expand it, and old messages still work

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

---

## Your files on disk when two people edit at once

*Appended after #22. These sit here rather than being slotted into an earlier section, because the
list is append-only.*

### #23 [survives] [old sync — trashed] The app stopped writing its own merge over the file you are editing

**2026-08-17 06:55.** `daemon/source-sync.mjs` used to call `fs.writeFileSync(full, merged)` when a
push conflicted — writing the server's merged version straight over your copy. That line is gone.

The comment left in its place says why, and names the cost:

> *"The merge was computed against the server's view of this path, not against the bytes on this
> disk, and the person owning this checkout is editing it — that is why there is a conflict at all.
> Writing here discards whatever they have typed since the push went out. On 2026-08-17 this replaced
> voice-dictated text four times in one session."*

The merged version stays on the server and is still retrievable. The warning changed to match:
`conflict on <files> — your copy is untouched; the merged version is on the server`, where it used
to say `conflict written to <files> — resolve the markers; the next save syncs`. No reason recorded
beyond that comment. `cf6e30cf0`, `bhief-of-staff`

### #24 [survives] [old sync — trashed] A file you are editing no longer gets conflict markers written into it

**2026-08-17 06:39**, sixteen minutes before #23 and the same class of thing.
`daemon/source-materializer.mjs` deletes `conflictText()`, which built a buffer of
`<<<<<<< local checkout`, your bytes, `=======`, the accepted bytes, `>>>>>>> accepted source` and
wrote it to disk — and `textBuffer()`, the check that decided a file was safe to do that to.

**So the materialiser no longer edits a file whose owner is in it.** No reason recorded.
`7c13e1052`, `bhief-of-staff`

---

## The server's own database

*Appended after #22, same reason as above.*

### #25 [survives] Why one index exists is now written next to it

**2026-08-17 07:51.** A comment was added to the schema in `server/lib/fleet-store.mjs` recording
what the pending-edit-activity index is for: `pendingEditActivities()` had no index it could use, so
it scanned the whole events table — the largest one — evaluating `json_extract` twice per row with no
`LIMIT`, **on every accepted source change.**

The comment records what that did: it wedged the single store worker for two minutes at a time while
the main thread stayed healthy, **so every store call behind it — login, fleet-search, chat — timed
out while every aggregate measure said the server was fine.** Observed at queue depth 61 with this
method at the head and its elapsed time still climbing past 118 seconds. `4a051ab77`, `bhief-of-staff`

### #26 [survives] Unresolved merge markers that had been committed into the schema were removed

**2026-08-17 08:10**, nineteen minutes after #25 and cleaning up after it. The commit that added that
comment left a git conflict in the file — literal `<<<<<<< HEAD` and `=======` lines, with the
comment present twice. This removes 18 lines: the markers and the duplicate copy.

**Nothing was lost.** The explanation survives on `main` at `server/lib/fleet-store.mjs:488`, and the
commit adds no lines at all — it is a pure deletion. `950a922e2`, `bhief-of-staff`

### #27 [survives] Sending fleet state stopped making one database round-trip per agent

**2026-08-17 04:12.** `_broadcastStateNow` looped over changed agents calling
`fleetStore.getAgent(id)` once each, and every one of those crosses to the store worker. Under churn
that serialised N round-trips behind every other store read. It now makes one bounded
`getAgentsByIds(pendingIds)` call and reads from the resulting map. `93c83710b`, `bhief-of-staff`

### #28 [survives] A batched read of agents returns the same information as reading them one at a time

**2026-08-17 04:16**, four minutes after #27 and required by it. `getAgentsByIds` had been building
its own narrower query than `getAgent` — no `agent_daemon_routes` join and neither runtime subquery.

That was survivable while it only fed callers wanting a name, and **silently wrong the moment it
stood in for `getAgent`**, which #27 had just made it do: without `runtime_open_status` every agent
hydrates as **HIBERNATING**, and without the route join there is no daemon route to project. Both
queries now select the same row shape. `2850506a5`, `mini-maintenance-pm`

---

## Messages

*Appended after #22, same reason as above.*

### #29 [survives] A message id you are given can now be read back

**2026-08-18 01:18.** The number the system hands out everywhere — `id:2923649` in `inbox()`, what
`chat()` returns, what `approval_id` and `amend_id` take — had no read path. This adds an
`event-by-id` request that takes a positive integer `event_id` and returns the event, or `null`.

As the comment puts it: that id *"is only a real reference if it can be read back. This is the
read."* `ed300a58c`, `msgid-reference`

---

## Records the server keeps about what happened

*Appended after #29. Append-only, so these sit here rather than beside related earlier entries.*

### #30 [survives] A permission prompt answered by the machine now leaves a record — it never did before

**2026-08-17 07:39.** When a prompt appears in an agent's terminal, `detectPrompt` classifies it two
ways: `surface`, meaning tell a human, or `auto-accept`, meaning **the daemon presses the key itself
on the agent's behalf** and reports that it did.

The server had a handler for the first and **no handler at all for the second, from 2026-05-19 —
when the sender was added — until this commit.** So for three months the branch that asks a human was
durably recorded, and **the branch that acts without one left no trace anywhere.**

This adds the missing case, so an auto-accepted prompt is recorded like the other kind. **The change
is the good news; the three months are the finding.** No reason recorded beyond the code comment.
`0e030ff17`, `history-integrity-pm`

### #31 [survives] The task table was documented as a rebuildable cache, and it is not one

**2026-08-17 07:39.** The schema comment said *"Materialized task state (cache, rebuilt from
events)"*, and it had said so for as long as git can see. **Nothing rebuilds that table from events.**

That matters because `removeTask()` and `pruneDoneTasks()` **hard-delete rows** — which is safe if
the row can be rebuilt and is not safe in fact: `success_criteria`, `blocked_by`, `metadata` and the
timestamps have no other copy. Transitions are separately recorded as `task_update` events, but those
carry the transition, not the row.

The comment now reads *"THE RECORD, not a cache: nothing rebuilds this table from events, so a column
lost here is lost."* The same commit adds synchronous transition recording so a transition is written
inside the same transaction as the row. **Nothing about the deletes changed here — only the claim
that made them look safe.** No reason recorded. `b18d29862`, `history-integrity-pm`

### #32 [survives] Loading the app stopped opening every saved version of every project just to count them

**2026-08-18 01:18.** Every project keeps a history of saved versions. Two facts about that history
are shown per project — **how many versions there are, and when the oldest one was** — and the app
asks for all of them together when it loads (`POST /history/shadow/changelog/batch`, up to 500
projects at a time).

**To get those two numbers it used to read every version of every project, in full**, including each
one's message text — then throw all of it away except the count and the oldest. Measured on the live
volume that day: **758 project histories**, and for a big one like `balancing-act`, 951 versions
taking **986 ms** on its own.

It now counts the versions without opening them, and opens only the two oldest — the only ones that
can be the answer. **987 ms became 29 ms** for that project; between 34× and 55× cheaper across the
ones measured.

**One behaviour genuinely changed:** the old form looked for the synthetic starting commit anywhere
in a history, the new one can only see it in the oldest two. A project whose starting commit sat in
the middle of its history would now be counted where it was not before. **Both versions were run over
all 758 histories on the live volume and agreed on every one**, so no such project exists — and the
commit writes that down as the line that predicted it if one is ever created.

**This is the only change in this file that measured a behaviour change across the whole population
before landing.** No reason recorded beyond the code comment. `2787cc075`, `app-lockup`

### #33 [survives] An empty function and the test that proved it did nothing were deleted

**2026-08-17 20:07.** `scheduleSubscriptionWakes()` had a body consisting only of a comment — observer
subscriptions keep messages discoverable but never create turns, so the function did nothing. It and
its test are removed. **No runtime behaviour changes**, which is the point of the entry: there was
nothing there to change. `3193e0c36`, `bhief-of-staff`

---

## Switches and levers

*Appended after #29.*

### #34 [gone] [old sync — trashed] A switch to turn the working-copy mirror off was added, and nothing could ever set it

**2026-08-17 15:40.** `PATCH /:name/mirror-paused` was added so a project could stop the mirror
writing the server's copy into your working directory. **No client ever called it.**

`git log -S "mirror-paused" --all` returns three commits: the one that added the literal, the one
that removed it, and a branch copy of the removal. **A caller would have appeared as a fourth.**

**Marked `[gone]`: `c16e8472a` deleted the route with the build-era mirror**, and `main` carries no
`mirror-paused` in `server/routes/projects.mjs`. No reason recorded. `60bac395d`, `bhief-of-staff`

### #35 [survives] [old sync — useful and retained] A mirror that lost its reply used to wait forever; now it gives up and retries

**2026-08-17 13:37.** The mirror was sent with a durable sender chosen so a dropped connection would
retry — but it passed no timeout, and `attemptTimeoutMs` defaults to `null`, so **each attempt waited
indefinitely. An attempt that never ends never fails, so the retry never ran.**

What that cost, from the commit: on 2026-08-17 a daemon received a mirror at 17:25:50, did the whole
job in two seconds, committed it and logged `mirrored bregman@edc2989`. **Its reply was lost in a
reconnect. The server waited on an attempt with no deadline, the build worker waited on the server,
the queue never released, and a mirror that had succeeded was recorded as "no daemon accepted the
mirror."**

Bounding the attempt is what makes the existing retry reachable. On `main` the values are
`MIRROR_ATTEMPT_TIMEOUT_MS = 60000` and `MIRROR_TOTAL_DEADLINE_MS = 150000`
(`server/unified-server.mjs:1529`), passed at `:1535` and consumed at `:1413`. No reason recorded.
`1c0ba3aff`, `doc-sync-pm`

---

### #36 [note] Two things in this file became gone while it was being written

**2026-08-19, `35143d4e7` — "Delete a guard that cannot work and an index nobody queries."** This
landed on `main` in the last few minutes and makes two earlier entries obsolete. **They are recorded
here rather than edited in place, because you have already read them.**

**#18 is now gone.** `bin/no-second-ingester-test.mjs` is no longer in the tree and no longer in
`npm run lint`. It was present at `3f95903ba` and is absent at `35143d4e7`.

**#16 and #21 are now gone.** `lastSourceFileChange` and its partial index are out of
`server/lib/fleet-store.mjs` — two occurrences at `3f95903ba`, zero at `35143d4e7`. **That closes the
residue #21 described: the index is no longer maintained on every write for a query nobody ran.**

**Worth one line, since it is the reason this section exists at all:** I checked both of these an hour
ago, found them present, and declined to mark them `[gone]` on the strength of being told they were
deleted. **They were staged and uncommitted then. They are committed now.** Both answers were correct
when measured; the measurement is what moved.

---

## Left behind by the revert

### #37 [survives] [old sync — erroneously retained] The LaTeX dependency detector is still in the tree and nothing uses it

**Found by `strip-old-sync`, 2026-08-19, while ruling on #4. Verified independently here.**

When the transitive-closure change was reverted (#4), the revert put `daemon/source-sync.mjs` back
and shrank `shared/tex-deps.mjs` — **but did not remove it.** The module is still on `main`:

```
$ git cat-file -s $(git rev-parse main:shared/tex-deps.mjs)
6129
$ git grep -n "tex-deps" main -- server/ daemon/ src/ cli/ bin/ shared/ mcp-server/ packages/
shared/tex-deps.mjs:1:// tex-deps.mjs — the SHARED LaTeX dependency detector.     ← its own header
$ git grep -l "tex-deps" main
scratch/git-protocol-review-preread.md · scratch/git-sync-protocol-design.md · shared/tex-deps.mjs
```

**6,129 bytes of real code — the detector that works out which files a LaTeX document pulls in — and
the only mention of it anywhere in production is its own first-line comment.** Not a test, not a
caller. Every other reference in the repository is prose in a design document.

**Why it matters now rather than as tidying:** working out what a document depends on is exactly the
mechanism the closure rule needs, and that rule is being finished. **So this is a working
implementation of the thing in flight, sitting unreferenced in the tree** — worth someone deciding
deliberately whether it is the starting point or the wrong shape, rather than leaving it to be
rediscovered.

**One thing that is not the same and should not be confused with it:** the accept branch carries a
successor, `shared/latex-deps.mjs`, and that one **has a test** —
`bin/a-latex-closure-that-is-membership-test.mjs` imports `latexDependencyClosure`, `scanLatexDeps`
and `stripTexComments`. It has no production caller **yet**, which is what work in progress looks
like rather than debris. **`tex-deps.mjs` on `main` has neither.** `e9c3ba890`, `bhief-of-staff`

---

## More changes, 2026-08-15 onward

*Written by `agent-x3kj`, merged in allocation order.*

### #38 [survives] A message you typed into a terminal before 2026-08-01 no longer shows that it came from one

**2026-08-15 (authored 2026-08-01 21:54).** `metadata.source` on a chat message had been answering two
different questions depending on who wrote it: the string `'terminal'`, meaning *how the message was
typed*, and the object `{ file, selector, url }`, meaning *where its body came from*. The only thing
telling them apart in the renderer was that a string has no `.file`.

This splits them. Transport becomes `metadata.via`; location stays `metadata.source` and is now always
an object. The server writes `metadata: { via: 'terminal' }` (`server/unified-server.mjs:9438` on
`main`), and the renderer's shape test goes away — the terminal mark reads `via`, the provenance chip
reads `source`.

**The part worth your attention is the one the commit flags and does not fix.** Its own message says:

> Rows stored before this carry `source: 'terminal'`. Whether to rewrite them is Skip's call and is
> asked separately; either way **no reader accepts both shapes**.

I checked that on `main` and it holds: the one reader of this field is
`mcp-server/fleet-tools.mjs:5719`, and it tests `via` only. So **every terminal message stored before
this commit silently lost its terminal mark** — the rows are intact, nothing displays them as
terminal-typed any more. I found no backfill.

*(Three `source === 'terminal'` hits do survive on `main` in `mcp-server/dashboard/search-index.mjs`,
but those read a database column named `source`, not `metadata.source`, and are byte-identical before
and after this commit — they are not a reader of this field. That is the positive control for the
zero: the string is present in the tree, so the grep works; it is absent from the readers that matter.)*

This is the **producer** half of the split. The consumer half is already in this file as **#11**, which
landed separately — that entry notes that without it the check *"would have kept compiling, kept
running, and silently stopped matching anything."* Both halves are on `main`. `10eb76da9`, `source-split`

---

## Recording a session, and classroom lectures

### #39 [survives] You can now record a session in the app, keep it private, and publish part of it

**2026-08-15 05:36.** Committed with the subject *"Compose accepted classroom lecture delta"* and **no
message body**, this is 104 files and 5,534 added lines — by a wide margin the largest change in the
four days. The subject describes how it was assembled, not what is in it, so here is what is in it.

**A recording feature that did not exist before.** `src/recording/` is new — `recorder.ts` (443 lines),
`playbackEngine.ts`, `playbackController.ts`, `draftOutbox.ts`, `recordingApi.ts` — with
`RecordingsButton` and `RecordingViewer` as the surfaces you would see. Ten new server routes in
`server/routes/projects.mjs` back it, including a **500 MB** raw audio upload
(`POST /:name/recording/:id/audio`).

**Private drafts are separated from published recordings**, and that is the real shape of it: a
recording is a private draft first (`/recording-drafts`, `/recording-draft/:id`) and becomes visible to
readers only through `POST /:name/recording/:id/publish`. `server/lib/recording-publication.mjs` and
`recording-audio-clip.mjs` do the publishing and the clipping, both with tests.

**An agent can propose which slice of a recording is the class, and cannot publish it.** New MCP tool
`propose_lecture_interval` takes a project, a recording id and a start/end in milliseconds. Its own
description states the boundary: *"The server records the authenticated fleet agent as proposer; **this
tool cannot publish**."* Publishing stays behind `PUT /:name/recording/:id/owner-interval` and the
publish route, both `requireRw`.

**One line in it is a name that does not mean what it says.** `server/lib/auth.mjs` ends with

```js
export const requireRecordingPrivateRead = requireRw
```

Four routes guard your private recording drafts with it. It reads like a distinct capability for
private material; it **is** the read-write token, exactly. Nothing is weaker than it looks — a private
draft needs RW, not the read token — but nothing is stronger either, and the name suggests a separate
permission that does not exist. This is the shape [Naming errata](docs/naming-errata.md) is for.

**Also folded into the same commit, unrelated to recording:** the window manager is extracted into
`packages/tldraw-wm/` — `wm-core.ts` moves nearly wholesale (592 lines in, 599 out of `src/wm/`), with
`layer-model.ts`, `gesture-policy.ts`, `viewport-coordinates.ts` and `managed-surfaces.ts` alongside it,
plus `tests/wm-package-boundary.test.mjs` to hold the line. Still on `main`.

**I have read this commit's server and MCP halves closely; I have not read its 60-odd client files line
by line.** What I say above about the canvas and window-manager side is from the file moves and the
stat, not from reading each diff, and I am marking that rather than filling it in. `5ab19281f`,
`testing-release-ops`

---

## Overleaf

### #40 [survives] A linked Overleaf project stopped being able to delete files it had never seen

**2026-08-16 19:59.** This is the one that explains the Bregman collapse, and the commit says so
plainly — the mechanism was *"executing exactly as written, not a bug in the sense of code diverging
from intent."*

**What it used to do.** When a pull came in from Overleaf, the server worked out what to delete by
diffing the remote's tracked files against the **whole project's** authority manifest. Anything in the
project that this remote did not have got deleted. But the manifest holds paths from every route into
the project — a local push's directory walk, a different remote — and a remote has no knowledge of
those. So **any linked remote could delete content it had never introduced**, simply by not having it.

The commit names the cost in your own project: *"the Bregman 461-to-7-file collapse was this
mechanism"* — 461 files down to 7.

**What it does now.** Each project persists `overleafSourceManifest`: what *that remote itself* last
reported having. Deletions are diffed against that baseline, so only paths the remote once had and now
does not are its business. The manifest that gets pushed is the union of the remote's own tree with
whatever authority held outside the remote's territory. The comment in
`server/lib/overleaf-sync.mjs:494` states the rule in one line:

> *"A remote can only be authoritative over paths it itself introduced."*

Live at `server/lib/overleaf-sync.mjs:494` and `:549` on `main`, with
`server/lib/overleaf-sync-remote-provenance.test.mjs` asserting the baseline is *"exactly what the
remote has, not the unioned authority."*

**Local-push manifest computation is deliberately untouched**, and the commit says it checked before
ruling out the tighter alternative: `balancing-act` has 33 git-tracked files against 107 untracked,
`eiv-paper` 7 against 22 — so a git-tracked-only manifest would have dropped most of both projects.
`a9074bc8e`, `claude-bregman-repair`
