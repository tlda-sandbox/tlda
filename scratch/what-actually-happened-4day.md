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

*Written by `agent-xkrt`, merged in allocation order.*

### #63 [survives] A stalled copy of your paper to one machine stops being re-sent forever

**2026-08-17 20:16.** When the server accepts a push it records a *replica* per linked machine,
carrying the command — which is base64 of every changed file. If a daemon never answers, that replica
stayed `pending` and kept its payload, and the fan-out re-sent it on every accepted revision.
`expireStalePendingReplicas` in `server/lib/source-lifecycle.mjs` now marks such a replica `expired`
and drops the command, keeping its binding, its daemon key, and a result saying to re-materialise from
the source revision. Six hours by default, `TLDA_PENDING_REPLICA_EXPIRY_HOURS`.

Measured in the commit, on the live volume: `replica.command` was **108,491,928 of the 130,251,627
bytes** of every lifecycle journal on the box, and one replica accepted at 06:55:31Z and still pending
seventeen hours later held **54,374,893** of that — 42% of the total. It was re-read by every
`GET /api/projects` and re-sent on every fan-out.

The commit says plainly that the first version scoped the sweep to the revision being written, which
made it almost a no-op, since a stuck replica is by definition on an older revision.

Addressed an actual problem. `d0c2aac49`, `bhief-of-staff`

### #64 [survives] A 621 MB table that had never once been deleted from gets swept

**2026-08-17 20:25.** `daemon_outbox_processed` is the at-most-once ledger — a daemon redelivers an
envelope it did not see acked, and this is how the server recognises one it already handled. The
commit reports the table had **a CREATE, a SELECT and an INSERT, and no DELETE anywhere in the tree**,
and had reached **6,376,523 rows and 621 MB**, spanning 2026-07-10 onward, inside a 9.6 GB database.

`_pruneDaemonOutboxLedger` in `server/lib/fleet-store.mjs` now deletes rows older than seven days
(`TLDA_DAEMON_OUTBOX_LEDGER_RETENTION_DAYS`). The sweep is rate-limited to once an hour rather than
run per envelope, because it is on the store's single worker thread — the same thread a 76-second scan
wedged earlier the same night.

**The ledger is pruned, not removed**, and the commit says why: a ledger that forgets too eagerly
processes redelivered work twice.

Addressed an actual problem. `b25dc9bf8`, `bhief-of-staff`

### #65 [survives] The sweep in #63 actually reclaimed the 54 MB it was written for

**2026-08-17 20:47.** #63 aged a replica from its own `updatedAt`. Run dry against the live volume it
reported *"pending expired: 0"* and reclaimed nothing from the one replica that mattered — because the
fan-out re-sends a pending replica on every accepted revision and each attempt refreshes `updatedAt`.
**A replica that has never once succeeded therefore looked permanently fresh, and the expiry could
never fire on exactly the replicas it exists for.** The clock is now the revision's `acceptedAt`.

This is 31 minutes after #63 and it is the entry to read if you want to know why this report's numbers
are worth anything: *"the fixture passed with the wrong clock. What caught it was a dry run against
real data, which is the only reason this is not shipped and silently doing nothing."*

Addressed an actual problem — the defect being its own predecessor. `f8719ca7e`, `bhief-of-staff`

### #66 [survives] Seeking in a recorded lecture stopped freezing the app for everyone else

**2026-08-17 21:08.** Both audio routes in `server/routes/projects.mjs` did `readFileSync(audioPath)`
then `.send(buf)` with `Accept-Ranges: none`, against a 500 MB upload limit — a synchronous read of an
entire lecture on the event loop, so one student opening one recording blocked every other request,
every socket message and every daemon RPC for the length of that read. The new `sendRecordingAudio`
uses `res.sendFile` with `acceptRanges: true`, so it streams, and seeking fetches the bytes around the
seek instead of the whole file.

Two smaller things carried in it: a corrupt metadata file no longer makes the audio unplayable (the
mime lookup falls back rather than throwing), and the error callback carries `sendFile`'s own status —
without which a player asking for a range past the end of the file, which is ordinary during seeking,
got a 500.

The commit records that its first test drove a **replica** of the handler, passed six for six, and
proved nothing about the route; importing the real function immediately failed the 416 case.

Addressed an actual problem. `1946a553b`, `bhief-of-staff`

### #67 [survives] A lecture whose metadata is broken shows up as broken instead of vanishing

**2026-08-17 21:09.** Both recording listings wrapped their per-file read in `catch { return null }`,
so a recording whose metadata would not parse was dropped and the endpoint answered
`200 {"recordings":[]}` whether there were none or one was corrupt. Unreadable entries now log
server-side and appear in the listing as `{ id, unreadable: true, error }`, with the id taken from the
filename.

The commit's own account of why this class matters: *"nothing is slow, so the lag profiler never sees
it, and nothing throws outward, so no guard does either. The only thing that finds it is a person
noticing their lecture is gone"* — and since recordings are for a class, that person is a student.

Addressed an actual problem, found by review while probing the audio path for something else.
`f92dfdef7`, `bhief-of-staff`

### #68 [survives] A file you deleted eleven days ago stopped blocking every edit you made

**2026-08-17 23:44.** The daemon now compares what the server says it holds against what is actually
on your disk — at bind and at every resync — and sends a deletion for anything missing.
`queueServerHeldButMissing` in `daemon/source-sync.mjs` walks `state.authorityManifest`, and any path
with no file behind it goes into `state.pending`, which the existing flush turns into `deletedFiles`.
A second hunk removes those paths from `authorityManifest` before the manifest is built, because a
path declared and deleted in the same push is refused outright.

Before this, nothing could notice. The watcher only reports paths it is watching, so a file deleted
while the daemon was down — or a dotfile, outside the watch set — was never reported, and its entry
sat in the server's manifest forever.

**The commit states the cost and it is the largest single number in this report:**
`.bak-before-deletion.tex` did this to `bregman` from **2026-08-07**, and every source push was
refused with `sourceManifest contains nonexistent authored file` for **eleven days** — still refusing
at 04:43 that morning. That is a claim about the log, not something I re-measured.

Addressed an actual problem. `c504ae687`, `bhief-of-staff`

### #69 [survives] Saving a paragraph stopped waiting on a 14 GB copy of your paper's history

**2026-08-18 01:12.** A push snapshots the project before the server judges it. That snapshot used to
be `cp -r` of the whole `.source-lifecycle` directory — the entire revision history, every revision
carrying its files' content. `snapshotLifecycleMutableState` in `server/lib/project-store.mjs` now
copies exactly two files, `authority.json` and `operations.json` (`LIFECYCLE_MUTABLE_FILES`),
on the ground that `revisions/`, `blobs/` and `evidence/` are content-addressed and append-only, so
nothing damages them and copying them protects nothing.

**The second half is the one that matters more.** Rollback used to `rm -rf` the live
`.source-lifecycle` and copy the snapshot back over it. Narrowing the snapshot alone would therefore
have *deleted the project's revision history* on the next stale-base push.
`restoreLifecycleMutableState` puts the two files back one at a time through a rename and never
unlinks the tree.

Measured, per the commit: on `bregman` the copy was **14 GB against a 33 MB source tree**, taken
before the server had decided anything and again in reverse on rollback — and the daemon allows one
in-flight source request per project, so the author's next edit queued behind it. Rejection latencies
on 08-17: **14m 26s, 21m 10s, 53m 47s.** It got worse the more the paper was written, because every
accepted push appends another revision to copy.

Addressed an actual problem. `9b5dcaafe`, `sync-manifest-reconcile`

### #70 [survives] A push the server never answers stops swallowing everything you type after it

**2026-08-18 01:02.** An in-flight source push had no deadline. One reply that never matched pinned
its project in `pendingProjects` for the life of the daemon process, and every later edit merged into
the queued payload and was never sent. `expireStalePending` in `daemon/source-sync.mjs` now releases a
project whose request has gone unanswered past `sourceChangeSettleDeadlineSeconds` and **hands back
the payload that queued behind it** so those edits go out.

Expiry is loud on purpose: `log.error` plus a `severity: 'critical'` `daemon-warning` that lights the
SyncErrorPill, because the give-up path beside it had dead-lettered three of his edits silently.

Two other things in the same commit, both about being able to see this at all:

- A `source-change-result` whose `requestId` is not one we hold used to be dropped in silence. It now
  logs a warning. The comment notes both server replay paths answer with the *stored* operation's
  requestId, so a mismatch is a real shape.
- The conflict message stopped telling you to *"resolve the markers"*. Nothing writes conflict markers
  any more, so that sentence sent you looking for text that is not in your file. It now says your copy
  was not modified and the server's version is on the server.

**The default deadline is 5400 s and the reasoning is worth reading in `shared/config.mjs`:** the
server is very late rather than silent — every rejected `bregman` operation eventually did get its
terminal result, up to 53m 47s later — so a short deadline would expire requests that were going to be
answered and put two concurrent pushes in flight against a server already struggling with one.

`createSourceSync` now **throws** if it is constructed without a positive deadline, so this cannot
silently default to nothing.

Addressed an actual problem: the commit measures the wedge holding `bregman` from 03:15 to 04:48 UTC
that morning, and a restart re-arming it within three minutes from the durable outbox.
`c9bfa258e`, `edits-dont-reach-the-file`

### #71 [survives] The app stopped storing a second copy of every file you ever pushed

**2026-08-18 00:23.** `GET /api/projects` reads every project's `operations.json` in full,
synchronously, on the event loop. `withoutFileContent` in `server/lib/source-lifecycle.mjs` strips
`content` and `encoding` from each stored effect's file entries — the bytes are already in `blobs/` —
and `descriptor` is no longer stored at all: it is hashed into `payloadFingerprint`, and the commit
reports a grep across server, shared, cli, daemon and mcp-server finding no reader.

Numbers from the commit, same 20 pushes of a 376 KB file through the real store: journal
**10,073,035 B → 26,164 B**, `JSON.parse` per call **52.16 ms → 1.55 ms**, `listRevisionLifecycles`
**139.76 ms → 1.16 ms**.

Addressed an actual problem. `ee508ca17`, `app-lockup`

### #72 [survives] Loading the app stopped reading the entire history of all 758 saved projects

**2026-08-18 01:00.** `readShadowIndexInfo` in `server/lib/shadow-changelog.mjs` wanted two facts —
how many versions a project has and which is oldest — and read the whole `git log` with subjects to
get them, discarding everything but the length and the first entry. Reading a subject means reading
the commit object, so it cost one object read per commit per project, on every app load, across 758
shadow repos. It now counts with `rev-list HEAD` and reads only the two oldest commits, since only
they can be the answer.

The comment records a trap worth keeping: `git log --reverse -n 2` applies the limit *before* the
reverse and returns the two **newest**, which is why the oldest pair comes off `rev-list`.

Measured in the commit: `balancing-act` 951 commits, **986.8 ms → 28.8 ms**; the full request
**38,289 ms → 7,501 ms** cold. It also reports the warm-cache case getting *worse* — 2,587 ms → 5,241 ms
— and does not hide it.

Addressed an actual problem. `006036217`, `app-lockup`

### #73 [survives] The journals that had already grown huge got shrunk too, not only new ones

**2026-08-18 01:07.** Same author, an hour after #71, correcting his own report of it: *"0a1f70e6d
stopped WRITING inline file bytes and the unread descriptor. It did not remove the ones already
stored, and I reported it as though it had."*

Every caller reads the whole journal, mutates one key and writes the object back, so a record written
before that change carried its bytes forward verbatim on every subsequent write, forever.
`journalStorageShape` now applies the shape to **every** record inside `writeOperationJournal`, so the
first push after this landed rewrote the file lean.

Measured in the commit: a journal built to 15 pushes on `main` — 7,554,935 B — handed one more push by
this code became **21,072 B**. Without it `bregman`'s 12.2 MB across 41 records would never have been
rewritten and `GET /api/projects` would have gone on parsing 13.3 MB, which is what #71 was for.

Addressed an actual problem. `218d50751`, `app-lockup`

### #74 [survives] A refused push now says which way your file list and the server's disagreed

**2026-08-18 01:13.** `processProjectPushSerialized` in `server/routes/projects.mjs` refused a push
with *"Proposed snapshot does not match sourceManifest"* and nothing else. The two directions are
opposite bugs: a path the manifest declares and the snapshot lacks is a file the daemon never sent; a
path the snapshot holds and the manifest omits is one it should have deleted. The error now carries
both counts and names up to eight paths on each side.

Behaviour is unchanged — same condition, same 409. This is only the message.

Addressed an actual problem: the commit quotes three log lines repeating unchanged four times in two
and a half hours while none of his edits reached the paper, and says telling the two apart meant
reading the live volume by hand every time the sets moved.

`9b5bed9f1`, `bhief-of-staff`

### #75 [survives] Reading a conversation stopped taking 39 seconds and returning the oldest messages

**2026-08-18 01:56.** `_queryAgentEventsForSearch` in `server/lib/fleet-store.mjs` found received
events with `events.id IN (SELECT event_id FROM recipients WHERE agent_id = ?)`. Nothing bounded that
subquery, so SQLite materialised **every id the agent had ever received — 110,759 for `fleet:skip`** —
probed `events` by rowid once per id across a 2.7 GB table, temp-b-tree sorted it, and only then
applied the LIMIT. All of that is paid before the limit, so the cost did not depend on the answer:
**one measured call took 39,450 ms to return 0 rows.** It runs on the store worker, which is what took
chat, inbox and search away while the app kept serving.

It now joins `recipients` and orders on that table's columns, so SQLite walks
`idx_recipients_agent_ts` in the order already wanted and stops at LIMIT. Measured on the live 9.5 GB
database for `fleet:skip`: **34 ms cold, 4 ms warm.**

**A second, separate behaviour change rides in the same commit and is worth its own line:** the
uncursored default ordered `timestamp ASC`, so the LIMIT took the *oldest* page of a busy agent's
entire traffic, and `searchAll` narrows to the counterparty in JS afterwards and cannot recover rows
the SQL never fetched. That is why reading a thread returned a handful of ancient messages instead of
recent ones. It now reads newest-first.

Addressed an actual problem. `ec83ccdaa`, `fleet-db-blocking`

### #76 [survives] An edit you made just before the daemon restarted gets sent

**2026-08-18 01:50.** `detectUnpushedLocalEdits` in `daemon/source-sync.mjs` runs once per watcher
start and compares the **bytes** of every file against the revision this checkout last materialised,
from the on-disk materialization journal. Anything that differs goes through the ordinary
`onFileChange` path.

**Nothing that normally notices an edit could notice this one.** chokidar was not running when the
edit happened, so there is no watcher event; and `startSourceWatcher` seeds `pathFingerprints` from
*current* disk, so the reconciler has no earlier fingerprint to differ against and never fires either.
The restart both caused the loss and was the only thing that could clear it. Fingerprints are a
within-process signal and cannot survive a restart; the materialization journal is on disk and does.

The check re-arms on **every** watcher start — process restart, chokidar error retry, resync
(`state._checkedForUnpushedEdits = false`) — because reseeding the fingerprints is precisely what
causes the blindness.

Measured on his paper: he rewrote a passage at 05:36:41Z, the daemon restarted at 05:38:14Z, and at
05:44 the server was still 165 bytes behind across three samples — **flat, not lagging.** Nobody was
going to send it; a person pushed it by hand from his checkout.

Addressed an actual problem, and the commit ran the counterfactual rather than reasoning about it:
without the check the test sends nothing at all, which is the reported loss exactly.
`0ce9b6722`, `edits-dont-reach-the-file`

### #77 [survives] The refusal evidence stopped being stored twice, without losing the copy that existed

**2026-08-18 01:52.** A refused push's `terminalResult` carried the whole stale-base evidence object —
one classification entry per file in the project, **3.95 MB across 13 records** on `bregman` — in the
file `GET /api/projects` parses synchronously. `submit` already writes that object to
`evidence/<id>.json`. `evidenceReference` now stores a `evidenceId` instead, and `hydrateOperation`
reads the file back on every path that returns an operation.

**The ordering constraint is the interesting part and the commit is explicit about it.** This could
not be done before #69 landed: rollback used to `rm -rf` the whole `.source-lifecycle` tree, which
deleted the evidence file the same refused request had just written — so **the inline copy was the
only copy**, and referencing it would have lost it. Measured against that cutover on the live volume:
of the evidence ids inline in the journal, **0 of 13 written before it have a file on disk, and 2 of 2
written after it do.**

So where the referent is missing the file is **written from the inline copy first**, which restores
what rollback destroyed rather than discarding it. `hydrateOperation` returns the record without its
evidence rather than throwing when the file is gone, because the caller is a replay answering a push.

Addressed an actual problem. `b9593f59f`, `app-lockup`

### #78 [survives] A line in your paper stopped reverting to its old wording under you

**2026-08-18 02:27.** He said it, that day, and the commit quotes him: *"you just dont use a earlier
build even if it ends later."* A line in his paper changed from what he had just asked for back to its
previous wording, and **he spent half an hour arguing with an agent that had done nothing wrong** —
the source was correct throughout and the render went backwards underneath him.

`runBuild` serialises builds per project, so two never overlap, but the lock orders them by
**invocation**, not by source: a build started from an older accepted revision can still be the last to
reach the publish step. `_runBuildInner` in `server/lib/build-runner.mjs` now reads
`readPublishedAcceptSeq(outDir)` from `build.stamp` and discards its own publish when
`isSupersededByPublished`.

**It could not heal itself, which is why it lasted.** Of the three publish points, the DVI publish was
the only one with no ordering guard; the doc-version sentinel and the persistent build status both
compare `acceptSeq` already. So the older build's DVI overwrote the newer one and wiped that target's
SVG cache, and every later page request re-rendered older text — while the guarded sentinel kept the
*newer* hash, so the viewer's reload observer saw nothing to correct.

Two decisions worth reading in the diff: `acceptSeq` is the ordering key because `sourceRevision` is a
content hash and cannot rank two revisions; and a missing or unparseable stamp reads as `null` rather
than `0`, since `0` would rank older than every real build and silently discard the first one after a
wipe. Equal still publishes, so a forced rebuild stays idempotent.

**He asked for it** — his words, same day, quoted in the commit — and it addressed a real defect he had
already paid half an hour for. `5296f6867`, `msgid-reference`

### #79 [survives] A push stopped being able to delete prose the server held and your machine did not

**2026-08-18 01:23.** The subject says *"reproduce, over the wire"*; the diff also **fixes it**. Two
lines in `daemon/source-sync.mjs` change the base of a source push from `serverHeadRevision` — what
the server said exists — to `materializedRevision`, what this machine actually wrote down.

The mechanism, and every step of it is a component behaving as designed:

1. The server holds text that exists only there.
2. Materialization plans to write it down. He is editing that file, so the guard from `7c13e1052` /
   `cf6e30cf0` **correctly** declines and leaves his file untouched.
3. His checkout therefore never contains that text.
4. The daemon pushes that file. A source-change carries **whole file contents**, and its base was the
   hash of what the server said exists rather than of what this machine holds. The base matched, the
   server accepted as-is, and the text was gone.

**Three passages of his writing were deleted from the server that day by a push the server accepted** —
`acceptSeq` up by one, no error on any surface. The commit's own line: *"the guard prevents local loss
by creating server loss."*

Basing on what we hold makes the base stale **by construction** after a declined materialization, so
the server answers stale-base and the three-way merge that already exists runs and keeps both sides.
Nothing new decides this — the honest number was already sitting beside the dishonest one.

The other half of the commit is `server/lib/push-base-means-content.test.mjs` plus a harness extracted
verbatim from an existing test: a spawned real `unified-server` child process, a real daemon-side
`createSourceSync`, and the daemon's own composed source-change delivered **over the socket**. That is
the wire, not the two ends — the commit says so in as many words, and ran the counterfactual.

Addressed an actual problem. `a896569ec`, `edits-dont-reach-the-file`

### #80 [survives] The written spec of how sync resolves a conflict stopped describing behaviour removed months earlier

**2026-08-18 03:24.** No production code in this commit — `docs/source-authority-state-machine.md` and
three test files.

Two separate things were asserting the wrong contract:

**The document said the daemon writes conflict markers into your checkout.** It stopped doing that in
`cf6e30cf0`, because it was overwriting a file its owner was editing — the doc's own new line says it
**replaced voice-dictated text four times in one session on 2026-08-17.** The live acceptance gate at
the bottom of that document read *"the linked checkout must contain both sides as conflict markers"*;
it now reads that the checkout must be **byte-identical to what its owner wrote**. The commit states
the consequence plainly: *"No implementation could have passed it since `cf6e30cf0`, and nothing
complained."*

**And it records a gap rather than papering over it:** the merged text is on the server and **is not
currently surfaced anywhere a person can see it.** That sentence is now in the document.

**The three tests required the defect #79 fixed** — that after a stale-base rejection the daemon
re-push against the authority revision the rejection named. A rejection teaches the server's head
*hash*, not its content, so that base is a claim the checkout cannot honour. The commit is explicit
that this is not a test rewritten until it went green: what those tests protect — two-machine
contention clearing itself without a human — was re-established independently on the real wire
*before* any of them was touched, and the diffs are one assertion apiece.

Addressed an actual problem. `b9d4302ae`, `edits-dont-reach-the-file`

### #81 [survives] A version of your paper became a git commit instead of a directory of snapshots

**2026-08-18 03:45.** The lifecycle store kept a directory per revision holding a snapshot file and a
parallel sha256 blob store. A revision is now a **commit in the project's own bare repository**: the
tree is the manifest, a file is a blob, the commit sha is the revision id
(`server/lib/source-git-store.mjs`, `server/lib/source-lifecycle.mjs`, 386 lines of it).

**The stated point is the history, not the storage:** the commits are the project's versions in
accepted order, and that is what gets mirrored into the author's checkout — *"their work is versioned
because accepting it IS committing it, not because something later remembered to."*

Three things in the diff that are decisions rather than mechanics:

- Advancing the head is a **compare-and-swap on `refs/tlda/source`**, so two overlapping accepts
  cannot interleave and the loser fails loudly.
- Identical content accepted twice is **two revisions**, because a commit carries when it happened and
  what it followed. Bootstrap's agreement check therefore compares manifests rather than ids — the
  commit says comparing ids would have held every bootstrap as a disagreement.
- `replaceTree` builds a tree from the given files alone rather than over the parent's, for a caller
  holding the complete manifest: a path that left the manifest is then absent **because it was not
  named**, rather than absent because somebody remembered to list it as deleted. *"Forgetting is how a
  file outlives its own removal."*

Revisions accepted before this stay readable at their `sha256:` ids and no project needs a migration
pass. The sharp edge the commit names itself: the two eras hash differently, so `revisionFileHash`
answers in git's blob space for both — otherwise the one push crossing the cutover would classify
every untouched file as changed.

**Neither** — nobody is quoted asking for this and no defect is named in the message. It is a
foundation the next four entries stand on, and #82 is where a user-visible loss gets fixed by it.
`6001197b4`, `actual-versioning`

### #82 [survives] Your prose gets committed to your own checkout when the server accepts it, not when the paper builds

**2026-08-18 03:58.** The only caller of the mirror was **the tail of a successful build**. So a paper
that did not build was a paper whose author's disk was never committed — the commit says that is how
**three hours of somebody's prose came to exist only in a working directory.**

The trigger moves to the accept. Same sender, same `mirror-shadow-ref`, same daemon receiver, same
`preserveAuthorCommit` compare-and-swap onto their branch — reached from the event that actually means
there is new work to preserve. The commit is explicit that nothing here is a second mirror.

Two things about how it sends:

- `refs/tlda/mirrored` is a **have**, so the bundle is `mirrored..source` rather than the project's
  whole history. The whole history in one base64 RPC body is what **timed out at 53 s on 2026-08-17
  and stopped mirroring `bregman`**. The ref advances only when a daemon took it, so a failed attempt
  bundles from the same basis next time rather than assuming this one landed.
- **Mirroring never rejects a push.** The revision is durable either way, and *"a sleeping machine is
  not a reason to refuse somebody's writing."*

The commit also collapses one hash formula into `shared/git-blob-id.mjs`, because manifests now name
git blobs and the materializer, the watcher's drift check and the replica payload all have to agree —
*"the formula had been written out five times by the end of this, and five copies disagree."* While a
daemon is older than its server the comparison **fails closed**: the blob checks throw and
materialization refuses, which is the safe direction.

Addressed an actual problem. `67a109593`, `actual-versioning`

*Continued by `agent-x3kj`.*

### #41 [survives] Three ways the fleet reported a failure that had not happened

**2026-08-16 21:04.** Three unrelated false alarms, one commit, each with a test that fails against the
old code.

**A mint that worked said it had not.** `mint({delegate: …})` reported *"mint joined, but returned no
agent id"* whenever the client's 15-second wait ran out while the daemon was still starting a slow
harness. The queued acknowledgement carries no `agent_id` field, and the mint branch read that absence
as a hard failure instead of checking `spawnResult.queued`.

**A ready terminal said it was not ready.** `terminalInputReady()` scanned only the last six non-blank
lines of a pane looking for a prompt glyph. A terminal whose prompt is followed by footer content — the
context-usage line, a rotating tip, the permission indicator — pushed the prompt out of that window and
was reported as not ready. It now scans the whole capture and uses ordering rather than a fixed window
to tell a current prompt from stale busy text.

**And the one that cost duplicate messages.** `chat()`'s queued branch told the caller only *"no server
ACK yet"* and did not say **don't resend** — unlike the sibling branch a few lines below it, which
already used `describeDurableOutcome()` for exactly that. Every resend mints a fresh `_tempId`, which is
invisible to every server-side idempotency check, so it **lands as a genuine duplicate message**.

The commit also records a negative result honestly: the originally suspected race in the chat insert
path was already closed on 2026-08-09, *"traced and confirmed before writing this fix."*
`daemon/terminal-rpc.mjs`, `mcp-server/fleet-tools.mjs`. `da1d76f0a`, `claude-fleet-reliability`

### #42 [survives] The shadow agents with the almost-right names were one mint being run twice

**2026-08-17 00:18.** This is the entry that explains a name you have been looking at all week.

The server's spawn handler ran `performSpawnRelay` with nothing marking an operation as **in flight**.
The only deduplication available recognised an *already-completed* spawn, because the row it checks is
written after the relay finishes. So under load — *"670 pending agents in the roster tonight"* — a spawn
slow enough to outlive the client's 15-second deadline got retried about a second later by the client's
own outbox, under the same operation id, while the first spawn was still running.

The retry ran a second, fully independent spawn for the same requested name, collided with the agent the
first one had just created, and was **name-rotated**. The commit's own description of the result:

> every mint tonight under load produced exactly this ~16s-later, first-letter-decremented shadow agent
> (`claude-X` → `blaude-X`, `synth-X` → `rynth-X`, etc), reproduced live against the testing env.

**I checked the rotation itself rather than taking the commit's word for it.** `allocateFreshFriendlyName`
at `server/lib/fleet-store.mjs:3665` on `main` walks the first letter *downward* through the alphabet on
collision — `for (let next = code - 1; next >= base; next--)`. So the signature is exactly as described:
a duplicate carries the requested name with its first letter stepped back one.

**Name rotation on collision is the design, not the bug** — `AGENTS.md` records you saying so, and it is
what stops a mint being rejected. The bug is that a retry of one mint *manufactured* the collision. The
fix is `coalesceInflight()` in the new `shared/inflight-coalesce.mjs`, the same check-then-set shape chat
already used, so a retry now joins the in-flight promise instead of running the relay twice. Live at
`server/unified-server.mjs` on `main`.

**One thing I did not establish.** A great many commits in this report — #15 through #21, #23, #24, #26,
#33, #34 and more — are authored by `bhief-of-staff`, and `b` is one letter below `c`. The *mechanism*
that produces such a name is the one above, and that is certain from the code. **Which collision produced
that particular agent I have not checked**, and I am not going to assert it from the shape of the name
alone. `217132a11`, `claude-fleet-reliability`

---

## The server's own database

### #43 [survives] The scan that froze the server for 77 seconds got an index

**2026-08-17 04:26.** `pendingEditActivities` ran an unindexed scan of the whole events table with three
`json_extract` calls per row. Measured on the testing box and quoted from the commit:
**76,698 ms for 1,769 rows**, blocking the event loop the whole time.

The fix is five lines: a partial expression index matching the query's own `WHERE` clause, built the same
shape as the two indexes directly above it. Live on `main` as `idx_events_pending_edit_activity`
(`server/lib/fleet-store.mjs:483`).

**This is the change that entry #25 documents.** #25 (`4a051ab77`, 07:51 the same morning) added the
comment explaining why the index exists — three and a half hours *after* this commit created it. Reading
the two together: this one is the repair, #25 is the note left beside it, and the comment now sits at
`server/lib/fleet-store.mjs:469`. `ed52460f1`, `bhief-of-staff`

---

## How your paper's history is stored

### #44 [survives] A new way of storing revisions that does not keep a whole copy of your paper each time

**2026-08-17 07:07.** The store this replaces kept **every revision as a directory holding a complete
inline copy of the project** — the commit measures it at **13 GB for one paper whose entire history is
22 MB of git objects** — and recorded lifecycle state in a single JSON file read and rewritten in full on
every update: **85 MB, 815 ms per touch, synchronous, on the server's main thread.** Builds waited on
those writes through an RPC with no timeout and hung; the commit says four did that day.

The replacement puts the whole model on git, and the mapping is one line: *"A revision is a commit, its
manifest is the tree, a file's bytes are a blob, and applied/built/mirrored are refs. Nothing stores
content and nothing rewrites a file to record a fact."*

Two details worth having. Refs live under `refs/tlda/`, so **no branch a person looks at is touched**.
And every move is a compare-and-swap, so a lost race fails loudly instead of leaving an
`activeTargetRevision` that nothing can clear — *"the state that wedged a paper for three hours and had
to be hand-edited out of a journal file."*

The load-bearing test asserts that twenty revisions of a 200 KB file add no second copy of it, which is
precisely the property the old store lacked.

**The commit lands it unwired** — *"Not wired to anything yet: `source-lifecycle.mjs` has 13 production
consumers and they change one at a time."* **That is no longer the state.** On `main` today
`server/lib/source-lifecycle.mjs:7` reads `import { createSourceGitStore } from './source-git-store.mjs'`,
so something has since connected it. Which commit did that is not in my allocation and I have not traced
it. `0e17f9ea2`, `bhief-of-staff`

---

## The server running out of memory

### #45 [survives] The server stopped holding every document anyone had ever opened

**2026-08-17 07:23.** The `rooms` map was unbounded for the life of the process — an entry left it only
by being replaced or by a full shutdown — so **server memory tracked every document ever opened rather
than the ones in use.** On 2026-08-17 the testing server sat at a **1.9 GB floor on a 3.9 GB machine with
no swap**, 97% of it anonymous, with 5,914 projects on the box. Only a restart brought it down.

Each resident document costs twice: the Yjs room, and `prevSnapshots`, which holds a full copy of every
record as the changelog diff baseline. A room with no live sessions, untouched past the idle threshold,
is now flushed, closed and dropped along with its baseline; the next access reloads it from disk.
`evictIdleRooms()` is live at `server/lib/sync-rooms.mjs:468`.

**The two things it deliberately does not do are the interesting half**, because each cheap shortcut
costs history rather than memory:

- It does not drop `prevSnapshots` without the room. `getOrCreateRoom` would hand back the live room
  without re-baselining, so the next edit would re-baseline instead of diffing and **never reach the
  changelog** — "the cheap half silently costs history."
- It does not treat a server-side read as liveness. Most rooms are created by reads that open no session,
  so a touch refreshes the idle mark rather than clearing it, and **only a live session prevents
  eviction**.

The commit names which test carries the weight: *"drop the flush before close and it fails, which is the
difference between memory management and data loss."* `2af5db002`, `mini-maintenance-pm`

---

## Minting agents (continued)

### #46 [survives] A mint that failed to bind stopped creating a new empty agent every 30 seconds

**2026-08-17 06:52.** `recordSeat` ended by calling `join()`, whose first act is a local worker-thread
write with a timeout of its own. That call sat inside the seat-request `try`, so **a failed local write
was caught by the seat-request handler, which asked the server for another seat.** The server has no
memory of a mint id, so every retry minted a fresh shell row and orphaned the previous one: *"alive,
named, never logged in, referenced by nothing, never marked dead."*

The count, from the commit: **171 rows with an empty `joined_at` since 08-06**, produced at the 30-second
backoff cap.

Four changes, one per link: recording a seat no longer joins; the seat-request loop returns as soon as a
`fleet_id` is recorded, so a mint holding a seat can never ask for a second; both unbounded `for (;;)`
loops take a deadline (`mintRegistrationDeadlineSeconds`, defaulting to the server's five-minute spawn
mailbox deadline, consumed at `daemon/mint-core.mjs:208`); and the pre-reserved bot seat is cleaned up
when `mint()` *returns* un-joined, not only when it throws — a branch that was unreachable while the
loops were unbounded, so **bounding them is what makes the cleanup reachable.**

**The cleanup has a guard worth stating**, because it is the difference between tidying and killing
something live: it runs only when no process is alive under the mint. An un-joined mint with a live
process is an agent that has not bound yet and can still bind through the login marker — *"marking its
seat dead would retire a live agent's identity."* That is `AGENTS.md`'s rule about `dead` being set only
explicitly, observed in a place where it would have been easy to miss.

**One line of provenance the commit volunteers.** The code is `mint-delegate-fix`'s, *"written into the
shared checkout and left uncommitted when it hibernated"* — committed here under a separate branch so it
was not one `rm` away from gone. `2b65d4575`, `mint-seat-retry-fix`

---

## Records the server keeps about what happened

### #47 [survives] Calling an agent "wedged" now leaves a trace; nothing still receives the verdict

**2026-08-17 03:11.** Twenty-three added lines, diagnostics only, and the finding is much larger than the
change.

**Before this, the question "did an agent get called wedged?" could not be answered from any instrument.**
`broadcastEvent` appends a control-plane trace only when the payload carries a trace id, and the
`agent_wedged` payload has none — so there was no log line, no trace and no persisted event. This adds the
warning line at `server/unified-server.mjs:1925`.

**And the broadcast reaches nothing.** The comment beside it claimed the event is *"consumed by the
per-agent status line"*; there is no such consumer. I checked this on `main` rather than taking it:
`git grep agent-wedged main -- src/` returns **zero**. *(Positive control: the same grep for symbols I know
are in `src/` returns hits, so the query works — the absence is real.)*

So the detector runs, decides, broadcasts, and **the verdict dies on the wire**, while `broadcastState`
still refreshes the roster row — meaning **a wedged agent looks ordinary rather than stuck**.

**The other half is worse and is why the entry matters.** The path that would *clear* a wedged verdict is
also unreachable: the only thing that clears one is `SpawnLibrarian.observeActivity`, whose single caller
is the `agent-activity` dispatcher case, and **nothing anywhere sends `agent-activity`** — the commit says
it has had no sender for as long as `git log -S` can see, and it is still zero in `src/` on `main`.
Meanwhile the branch that *declares* an agent wedged is live. **So the verdict can be reached and cannot
be taken back, and goes nowhere either way.**

The commit deliberately stops there and says why: repairing either half changes what the fleet reports
about an agent, so *"whoever takes that decides both together"* — feed `observeActivity` from the live
successor event, and either give `agent-wedged` a receiver or delete the detector. **That decision is still
open.**

It also records being wrong once: an earlier draft asserted the status-line consumer on the strength of
that stale comment, and credits `history-wire-audit` with catching it. `ecf5b8f3d`, `history-integrity-pm`

### #48 [survives] The last thing that could have reloaded your tab is gone

**2026-08-17 03:29.** `POST /api/fleet/reload-client` answered `{ok: true, matched, sent}` for something
that **provably could not happen**. It sent `{type: 'reload', …}`; the browser dispatches on `msg.event`,
and its only `msg.type` branch is the request/reply path gated on `msg.id`. So the reload branch was
unreachable — the route counted the socket write, saw `sent > 0`, and reported success.

**Its only test asserted the fan-out arithmetic and never that a client acted, so the suite was green
over it.**

It was deleted rather than repaired, and the commit gives your ruling as the reason: forced auto-reload
was removed deliberately, and `AGENTS.md` §"An open user tab is not a deployment target" carries it. So
*"the correct end state is that no surface can reload his tab. Making the `ok` conditional would leave a
working forced-reload behind a corrected return value, which is the opposite of what was decided."*

The whole set went: the route, its import, `server/lib/targeted-client-control.mjs`, its test, and the
dead branch in the client. **I verified the deletion holds** — `reloadHumanFleetClients`,
`targeted-client-control` and `reload-client` all return **zero** on `main` across `server/` and `src/`.
*(Positive control: `signal:reload` — a different mechanism with a confusingly similar name, the live Yjs
signal for LaTeX rebuilds — still returns hits in `src/useYjsSync.ts` and `server/lib/build-runner.mjs`,
unchanged. So the grep works, and the right thing survived while the wrong thing went.)*

The client branch went too, on the same rule as §"A revert is not done until the control goes too": *"an
unreachable reload handler sitting in the client is what made this pair read as wired."* `3dcf02b9f`,
`history-integrity-pm`

### #49 [survives] One retried request stopped doing the work twice — for all 82 kinds of request, not just the two already patched

**2026-08-17 07:15.** The general form of #42, seven hours later, and it names what #42 alone would have
left behind.

Two frames carrying the same `operation_id` are the same logical operation — that is what the id means —
so the work behind them must run once. It did not. The client's outbox retries under that id whenever its
wait passes 15 seconds, so **any slow operation is routinely delivered twice**, and the second delivery
ran the whole handler again. The only deduplication read a row written *after* the handler returns, so a
retry landing mid-flight sailed past it.

**What that cost, measured:** one `delegate()` of a recurring task produced **four notifications** — two
`delegate` events with consecutive ids from the two runs, then two `timer` events, because each run wrote
a pending reminder with the same `fire_at` and both fired later. *"One call, one task row, four events."*

**The reasoning for where the fix goes is worth reading**, because it is the rule you keep having to
restate: `217132a11` (#42) had fixed exactly this for `spawn` two hours earlier, inline, and chat had its
own copy. Fixing `delegate` the same way *"would have been a third copy of one guard with the other 79
operation types still exposed — a pile of special cases where the rule is general."* So the guard goes in
the dispatcher, once, and covers every type.

**And it is not the same helper as #42, for a stated reason.** `coalesceInflight` hands both callers the
same promise, which cannot work here: handlers reply by side effect to a specific request id, so the
second frame would never be answered. Instead the second frame waits for the first attempt and then
re-dispatches, answered from storage against its own id. The wrapper awaits the **recorded result**, not
merely the handler, because `reply()` fires the record write without awaiting it — so *"the handler
returned"* does not yet mean *"the result is readable"*. Live on `main` at `server/unified-server.mjs:6271`
and `:6300`.

**Two things it says plainly rather than hiding.** `_spawnInflight` is now redundant and is **left in
place on purpose** — removing it here would mean a revert of this wrapper silently un-protects spawn, the
one case already known to have cost real duplicate agents. *(Still 2 occurrences on `main`.)* And the
known limit: an operation that returns without calling `reply()` or `error()` records nothing, so a retry
re-runs it.

**Proved over the wire, not in-process** — a real server, two same-`operation_id` frames down one socket,
failing against stock `main` and passing with the fix, and asserting that **both frames are answered**,
because a coalesce that strands the retry would hide the duplicate and make the client retry again.
`cacc361d7`, `history-integrity-pm`

### #50 [survives] The agent rows in your panel that showed no model can now say what they are

**2026-08-17 03:25.** An earlier fix made a newly minted seat record its model, which does nothing for
rows that predate it. This backfills them from a fact the daemon already had —
`launch_recipe.modelSpec.alias` in `daemon-mints.sqlite`, the spec the daemon actually resolved and
launched.

The server gains an `agent-model` handler because **the daemon owns the fact and the server records it**,
which is the boundary `AGENTS.md` states. It is fill-only: a row that already has a model keeps the
seat's own record.

**It reports what it cannot do rather than claiming a clean sweep:** *"556 of the 1701 modelless live
agents are nameable from this daemon's store; the script says so."* The other ~1,145 stay blank.

**The wire test is the right shape and says why** — it sends over a real socket and reads the row back off
disk, *"with an unrecognised type the server replies ok and writes nothing, so a handler-shaped assertion
in one process would prove nothing."* That is `AGENTS.md` §"Prove the wire, not the two ends" being
applied rather than cited.

**One flag on the reason.** The commit says *"Skip's panel is full of rows that predate it — those are the
expansions he was looking at."* **That is the author's account of what you were looking at, not a
citation**, and I did not find the message behind it. The defect is real and checkable either way: rows
existed with no model and the daemon held the answer. `8687158d6`, `panel-model-row`

### #51 [survives] You can now ask the server how many documents it is holding in memory

**2026-08-17 07:59.** `/api/runtime-status` gained `rooms_resident` and `rooms_idle`
(`server/lib/runtime-status.mjs:115` on `main`). This is the instrument for #45.

`listActiveRooms()` already existed and **nothing surfaced it**, so on 2026-08-17 nobody could answer
*"how many rooms are resident"* about a server whose memory was dominated by resident rooms. The commit
records how that question got answered instead, and it is the cautionary half:

> The question got answered from a `fly logs --no-tail` window instead — which is roughly two minutes,
> reports "no rooms created" for a process holding hundreds, and **produced a confidently wrong
> measurement that went upward before it was caught.**

**The design detail that matters:** an absent measurement reports `{unavailable: true}` rather than zero,
because *"nobody measured"* and *"nothing resident"* are different answers **and the second is the one
that misleads**. The tests assert the count follows an actual eviction, that unmeasured never reads as
zero, and that a genuine zero still reports as zero. `6bd604eeb`, `mini-maintenance-pm`

*Continued by `agent-xkrt`.*

### #76 [survives] An edit you made just before the daemon restarted gets sent

**2026-08-18 01:50.** `detectUnpushedLocalEdits` in `daemon/source-sync.mjs` runs once per watcher
start and compares the **bytes** of every file against the revision this checkout last materialised,
from the on-disk materialization journal. Anything that differs goes through the ordinary
`onFileChange` path.

**Nothing that normally notices an edit could notice this one.** chokidar was not running when the
edit happened, so there is no watcher event; and `startSourceWatcher` seeds `pathFingerprints` from
*current* disk, so the reconciler has no earlier fingerprint to differ against and never fires either.
The restart both caused the loss and was the only thing that could clear it. Fingerprints are a
within-process signal and cannot survive a restart; the materialization journal is on disk and does.

The check re-arms on **every** watcher start — process restart, chokidar error retry, resync
(`state._checkedForUnpushedEdits = false`) — because reseeding the fingerprints is precisely what
causes the blindness.

Measured on his paper: he rewrote a passage at 05:36:41Z, the daemon restarted at 05:38:14Z, and at
05:44 the server was still 165 bytes behind across three samples — **flat, not lagging.** Nobody was
going to send it; a person pushed it by hand from his checkout.

Addressed an actual problem, and the commit ran the counterfactual rather than reasoning about it:
without the check the test sends nothing at all, which is the reported loss exactly.
`0ce9b6722`, `edits-dont-reach-the-file`

### #77 [survives] The refusal evidence stopped being stored twice, without losing the copy that existed

**2026-08-18 01:52.** A refused push's `terminalResult` carried the whole stale-base evidence object —
one classification entry per file in the project, **3.95 MB across 13 records** on `bregman` — in the
file `GET /api/projects` parses synchronously. `submit` already writes that object to
`evidence/<id>.json`. `evidenceReference` now stores a `evidenceId` instead, and `hydrateOperation`
reads the file back on every path that returns an operation.

**The ordering constraint is the interesting part and the commit is explicit about it.** This could
not be done before #69 landed: rollback used to `rm -rf` the whole `.source-lifecycle` tree, which
deleted the evidence file the same refused request had just written — so **the inline copy was the
only copy**, and referencing it would have lost it. Measured against that cutover on the live volume:
of the evidence ids inline in the journal, **0 of 13 written before it have a file on disk, and 2 of 2
written after it do.**

So where the referent is missing the file is **written from the inline copy first**, which restores
what rollback destroyed rather than discarding it. `hydrateOperation` returns the record without its
evidence rather than throwing when the file is gone, because the caller is a replay answering a push.

Addressed an actual problem. `b9593f59f`, `app-lockup`

### #78 [survives] A line in your paper stopped reverting to its old wording under you

**2026-08-18 02:27.** He said it, that day, and the commit quotes him: *"you just dont use a earlier
build even if it ends later."* A line in his paper changed from what he had just asked for back to its
previous wording, and **he spent half an hour arguing with an agent that had done nothing wrong** —
the source was correct throughout and the render went backwards underneath him.

`runBuild` serialises builds per project, so two never overlap, but the lock orders them by
**invocation**, not by source: a build started from an older accepted revision can still be the last to
reach the publish step. `_runBuildInner` in `server/lib/build-runner.mjs` now reads
`readPublishedAcceptSeq(outDir)` from `build.stamp` and discards its own publish when
`isSupersededByPublished`.

**It could not heal itself, which is why it lasted.** Of the three publish points, the DVI publish was
the only one with no ordering guard; the doc-version sentinel and the persistent build status both
compare `acceptSeq` already. So the older build's DVI overwrote the newer one and wiped that target's
SVG cache, and every later page request re-rendered older text — while the guarded sentinel kept the
*newer* hash, so the viewer's reload observer saw nothing to correct.

Two decisions worth reading in the diff: `acceptSeq` is the ordering key because `sourceRevision` is a
content hash and cannot rank two revisions; and a missing or unparseable stamp reads as `null` rather
than `0`, since `0` would rank older than every real build and silently discard the first one after a
wipe. Equal still publishes, so a forced rebuild stays idempotent.

**He asked for it** — his words, same day, quoted in the commit — and it addressed a real defect he had
already paid half an hour for. `5296f6867`, `msgid-reference`

### #79 [survives] A push stopped being able to delete prose the server held and your machine did not

**2026-08-18 01:23.** The subject says *"reproduce, over the wire"*; the diff also **fixes it**. Two
lines in `daemon/source-sync.mjs` change the base of a source push from `serverHeadRevision` — what
the server said exists — to `materializedRevision`, what this machine actually wrote down.

The mechanism, and every step of it is a component behaving as designed:

1. The server holds text that exists only there.
2. Materialization plans to write it down. He is editing that file, so the guard from `7c13e1052` /
   `cf6e30cf0` **correctly** declines and leaves his file untouched.
3. His checkout therefore never contains that text.
4. The daemon pushes that file. A source-change carries **whole file contents**, and its base was the
   hash of what the server said exists rather than of what this machine holds. The base matched, the
   server accepted as-is, and the text was gone.

**Three passages of his writing were deleted from the server that day by a push the server accepted** —
`acceptSeq` up by one, no error on any surface. The commit's own line: *"the guard prevents local loss
by creating server loss."*

Basing on what we hold makes the base stale **by construction** after a declined materialization, so
the server answers stale-base and the three-way merge that already exists runs and keeps both sides.
Nothing new decides this — the honest number was already sitting beside the dishonest one.

The other half of the commit is `server/lib/push-base-means-content.test.mjs` plus a harness extracted
verbatim from an existing test: a spawned real `unified-server` child process, a real daemon-side
`createSourceSync`, and the daemon's own composed source-change delivered **over the socket**. That is
the wire, not the two ends — the commit says so in as many words, and ran the counterfactual.

Addressed an actual problem. `a896569ec`, `edits-dont-reach-the-file`

### #80 [survives] The written spec of how sync resolves a conflict stopped describing behaviour removed months earlier

**2026-08-18 03:24.** No production code in this commit — `docs/source-authority-state-machine.md` and
three test files.

Two separate things were asserting the wrong contract:

**The document said the daemon writes conflict markers into your checkout.** It stopped doing that in
`cf6e30cf0`, because it was overwriting a file its owner was editing — the doc's own new line says it
**replaced voice-dictated text four times in one session on 2026-08-17.** The live acceptance gate at
the bottom of that document read *"the linked checkout must contain both sides as conflict markers"*;
it now reads that the checkout must be **byte-identical to what its owner wrote**. The commit states
the consequence plainly: *"No implementation could have passed it since `cf6e30cf0`, and nothing
complained."*

**And it records a gap rather than papering over it:** the merged text is on the server and **is not
currently surfaced anywhere a person can see it.** That sentence is now in the document.

**The three tests required the defect #79 fixed** — that after a stale-base rejection the daemon
re-push against the authority revision the rejection named. A rejection teaches the server's head
*hash*, not its content, so that base is a claim the checkout cannot honour. The commit is explicit
that this is not a test rewritten until it went green: what those tests protect — two-machine
contention clearing itself without a human — was re-established independently on the real wire
*before* any of them was touched, and the diffs are one assertion apiece.

Addressed an actual problem. `b9d4302ae`, `edits-dont-reach-the-file`

### #81 [survives] A version of your paper became a git commit instead of a directory of snapshots

**2026-08-18 03:45.** The lifecycle store kept a directory per revision holding a snapshot file and a
parallel sha256 blob store. A revision is now a **commit in the project's own bare repository**: the
tree is the manifest, a file is a blob, the commit sha is the revision id
(`server/lib/source-git-store.mjs`, `server/lib/source-lifecycle.mjs`, 386 lines of it).

**This closes a loop `#44` left open.** That entry covers the commit that built the git-backed
revision store, whose own message says it is *"not wired to anything yet."* **It is wired now** —
`server/lib/source-lifecycle.mjs` imports `createSourceGitStore`, verified on `main` — **and this is
the change that wired it.**

**The stated point is the history, not the storage:** the commits are the project's versions in
accepted order, and that is what gets mirrored into the author's checkout — *"their work is versioned
because accepting it IS committing it, not because something later remembered to."*

Three things in the diff that are decisions rather than mechanics:

- Advancing the head is a **compare-and-swap on `refs/tlda/source`**, so two overlapping accepts
  cannot interleave and the loser fails loudly.
- Identical content accepted twice is **two revisions**, because a commit carries when it happened and
  what it followed. Bootstrap's agreement check therefore compares manifests rather than ids — the
  commit says comparing ids would have held every bootstrap as a disagreement.
- `replaceTree` builds a tree from the given files alone rather than over the parent's, for a caller
  holding the complete manifest: a path that left the manifest is then absent **because it was not
  named**, rather than absent because somebody remembered to list it as deleted. *"Forgetting is how a
  file outlives its own removal."*

Revisions accepted before this stay readable at their `sha256:` ids and no project needs a migration
pass. The sharp edge the commit names itself: the two eras hash differently, so `revisionFileHash`
answers in git's blob space for both — otherwise the one push crossing the cutover would classify
every untouched file as changed.

**Neither** — nobody is quoted asking for this and no defect is named in the message. It is a
foundation the next four entries stand on, and #82 is where a user-visible loss gets fixed by it.
`6001197b4`, `actual-versioning`

### #82 [survives] Your prose gets committed to your own checkout when the server accepts it, not when the paper builds

**2026-08-18 03:58.** The only caller of the mirror was **the tail of a successful build**. So a paper
that did not build was a paper whose author's disk was never committed — the commit says that is how
**three hours of somebody's prose came to exist only in a working directory.**

The trigger moves to the accept. Same sender, same `mirror-shadow-ref`, same daemon receiver, same
`preserveAuthorCommit` compare-and-swap onto their branch — reached from the event that actually means
there is new work to preserve. The commit is explicit that nothing here is a second mirror.

Two things about how it sends:

- `refs/tlda/mirrored` is a **have**, so the bundle is `mirrored..source` rather than the project's
  whole history. The whole history in one base64 RPC body is what **timed out at 53 s on 2026-08-17
  and stopped mirroring `bregman`**. The ref advances only when a daemon took it, so a failed attempt
  bundles from the same basis next time rather than assuming this one landed.
- **Mirroring never rejects a push.** The revision is durable either way, and *"a sleeping machine is
  not a reason to refuse somebody's writing."*

The commit also collapses one hash formula into `shared/git-blob-id.mjs`, because manifests now name
git blobs and the materializer, the watcher's drift check and the replica payload all have to agree —
*"the formula had been written out five times by the end of this, and five copies disagree."* While a
daemon is older than its server the comparison **fails closed**: the blob checks throw and
materialization refuses, which is the safe direction.

Addressed an actual problem. `67a109593`, `actual-versioning`

### #83 [survives] The old build-time mirror is gone, and so is the per-project switch that existed to stop it damaging your history

**2026-08-18 04:11.** With #82 driving mirroring from the accept, the copy in the build's tail is the
old mechanism. 65 lines out of `finalizeBuildVersion`, the mirror phase recordings in
`build-dispatch.mjs`, and the part of the push route that only made sense while the build owned it.
The mirror phase now has one writer.

**`mirrorPaused` goes with it, and this is the part worth reading.** That switch was a lever for
turning sync off for one project. It existed because the build mirror committed the **shadow's**
content, which lags the accepted source and does not converge — while a render was wedged it
re-applied its stale copy on every build. On 2026-08-17 **four mirror commits took the same two
changes out of `bregman`'s HEAD**, and disk was untouched, which is why nothing surfaced it: `git log`
showed the work landed and `git show HEAD:file` showed it gone. The accept mirror commits the accepted
revision, which **is** the head, so it cannot be stale by construction.

**I checked the revert went all the way.** `mirrorPaused` appears twice on `main` — once in
`docs/source-authority-state-machine.md` and once in a `build-runner.mjs` comment, both explaining its
removal. No route, no project field write, no settings control. `git grep mirrorPaused main -- src
server/routes` is empty.

The surface travelled with the mechanism rather than being left behind: `lastMirrorSuccess`,
`lastMirrorFailure` and the doc-version sentinel write are in `mirrorAcceptedRevision` now, so
`SyncErrorPill` still learns about a failed checkpoint.

Addressed an actual problem. `c16e8472a`, `actual-versioning`

### #84 [survives] The app stopped telling you your paper failed to compile when it had compiled

**2026-08-18 05:27.** `projectRevisionStatus` in `server/lib/source-lifecycle.mjs` counted `mirror`
among the phases deciding a document's build status, so `mirror_failed` set `buildStatus: error` with
`buildPhase: mirror` — **on a build whose log ended `Build complete in 20.8s` over 88 rendered pages,
with a null error field.** The phase list is now `['build', 'version']`.

The mirror stopped being a build phase when #82 moved it to the accept, and it fails for reasons that
say nothing about the document: a laptop asleep, a staged conflict in a checkout, a machine that does
not hold the project. A *pending* mirror had the same problem one notch quieter — it reported the
document as still building, forever.

The mirror's own state is still returned. It just does not get to answer *"did this document build."*

Addressed an actual problem. `53718a35b`, `actual-versioning`

### #85 [survives] Two pushes close together stopped producing a message saying you had staged something you had not

**2026-08-18 05:43.** `mirrorAcceptedRevision` is kicked off per accepted push and never awaited, so
two mirrors for one project ran concurrently and collided inside `preserveAuthorCommit` **on the
author's real git index**. The later one committed and pointed the index at its own blobs; the earlier
one then found an index matching neither the HEAD it captured nor its own shadow entry, and refused.
`serializeProjectMirror` in `server/routes/projects.mjs` now chains them one at a time per project.

**The refusal read as the author having staged something, and they had not.** By the time anyone
looked the winner had finished and `git diff --cached` was empty — which is what made it invisible from
outside. It produced `cannot preserve bregman@394f283: staged bregman-lower-bound.tex differs from
shadow` on his live paper at 09:24:51Z.

Reproduced with two concurrent `mirrorShadowRef` calls on one checkout: one of the two fails every
run, and which guard catches it depends on interleaving. **The guards are correct and stay** — the
commit's own line is that they must not be handed a race to adjudicate.

Addressed an actual problem. `d89d20bb8`, `actual-versioning`

### #86 [survives] Activity cards stopped showing you what was happening seven minutes ago

**2026-08-18 06:10.** He said it that day, quoted at the top of the commit: *"why are activity cards
fucking brokeb"*. **The cards were correct and painting in 6–22 ms. They were describing up to seven
minutes ago.**

`inflight` in `daemon/delivery-runtime.mjs` keeps a row from being sent twice in one flush pass. It
was cleared by an ack, an error, a failed send, or a reconnect — **and by nothing else.** A message the
server *received* and never answered stayed in it forever, was skipped on every pass, and kept its
slot in the 100-row window `flushDurable` draws from. It is now a Map of id → send time, and a row
held past `outboxInflightDeadlineSeconds` (default 120) releases its slot and is offered again, with a
`log.warn` naming the wait.

Measured on `mini:testing` at 09:59Z: **1,496 pending, oldest 09:36:54Z — a 22-minute-deep queue.**
The seven oldest rows were `source-change`, ~325 KB each, attempts=3, last attempted 09:54:34 and
never again — his `bregman` pushes, rejected with a conflict the daemon logged ten times. **387 of the
rows behind them were the activity events he was watching.** `daemon_sent_at_ms` is stamped when the
message is built, so the 65 s → 428 s client-side latency was queue residency, not network time.

The commit is explicit about its own scope: this is a backstop, not a retry policy, and *"the cure for
a rejection that never acks belongs on the server side, where the rejection is, and is not in this
commit."*

**He reported it** — his words, that morning — and it addressed a measured defect.
`7390a7ba5`, `msgid-reference`

### #87 [survives] An agent told it has no preamble now gets told the macros could not be read

**2026-08-18 05:49.** An agent working in `bregman-lower-bound` was told *"you have no project
preamble set"* while **56 macros sat in that project's artifact** and `configuration()` reported all
of them. It made two redundant `configuration()` calls and filed a report. **Skip set his preamble
twice for the same sentence.**

The lint decided its wording from `Object.keys(macros).length`, and **every** upstream failure produced
`{}` — a 2 s fetch timeout, a non-ok response, a thrown error, a project that resolved to nothing, and
the route answering `200 {macros:{}}` for a missing project, a missing artifact and a parse failure
alike. The commit counts nine ways to be empty, one of which meant what the sentence claimed.

Two halves:

- `checkChatRender` in `shared/chat-render-check.mjs` now defaults `macros` to **`null`**, not `{}`.
  Null means *could not be determined*; `{}` means *measured, and empty*. When it is null the message
  says the preamble could not be read and that the math may render correctly for him anyway, instead of
  telling an agent to set something it already has. The default matters on its own: a caller that
  passes nothing has measured nothing, which also corrects `daemon/local-artifacts.mjs`, which never
  asked the server anything and was still reporting a preamble unset.
- `GET /:name/macros` in `server/routes/projects.mjs` now answers **404** for no such project, **404**
  for an artifact that does not exist because the project has never been built, and **500** for one it
  cannot parse. An empty body is only ever a document that really has no macros.

The agent's own words for what it wanted, quoted in the commit: *"a correct instrument would have said
'macros didn't load' and I'd have shrugged and used plain LaTeX immediately."*

Addressed an actual problem. `9c5b74942`, `msgid-reference`
