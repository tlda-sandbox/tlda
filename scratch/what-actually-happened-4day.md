# What actually happened — 2026-08-15 to 2026-08-19

**239 commits landed on `main` in four days. 125 of them changed the server or the daemon.**

Everything below is read from the diffs, not from the commit messages. Each entry names the file and
the symbol, so you can disagree with it by reading the code. Sections are areas of the app; entries
inside a section run oldest to newest.

**Two substitutions were made throughout, after the entries were written. Neither changes a fact
and both are visible here rather than left to be discovered.**

**Project names are replaced by what the project is** — *"one large project, 951 commits"*, *"a
project of 461 files reduced to 7"*, *"one live project has 33 tracked files against 107
untracked"*. **Every measurement, count, file path, sha and timestamp is exactly as it was
measured.** Where a phrase reads as deliberately unspecific, that is this substitution and not an
entry that was written vaguely.

**Agent names that contained a project name are replaced by the agent's fleet id** — `fleet:ce75215d`
and `fleet:74f83659`. That is a dereference, not a redaction: the id is the address and the name was
only ever a pointer at it, so the record of who did the work is intact and resolvable.

**"No reason recorded" means the commit has no message body at all** — not that it was unjustified.
Fifteen changes to server or daemon behaviour landed that way.

**All 113 entries are here.** Every server and daemon change in the window has one, written from its
diff by four of us: #1–#37 and #3b by `audit-2wk`, #38–#62 by `agent-x3kj`, #63–#87 by `agent-xkrt`,
#88–#112 by `agent-ya3n`. **Numbers are stable and there are no gaps.**

**One mark on every entry, and it answers one question: is this in the code after the sync strip.**
**Which tree a mark was measured against decides what it says, and the tree has moved three times
while this was written.** Non-sync marks were measured at `old-sync-deletion-land` @ `387de3255`;
the strip does not reach that code, so they are unaffected. **Sync marks were re-judged against the
design at `accept-path-daemon-push` @ `fb6ef0a56`** — `bb3defb0f` (the server rebases) and
`fb6ef0a56` landed after the earlier sha, and `bc66c000c` after that. **Measuring the same entry at
`387de3255` can say a design you rejected shipped; measuring it at `fb6ef0a56` says the correction
did.**

- **`[cut]`** — gone after the strip. You can skip the entry.
- **`[should have been cut]`** — still there and should not be.
- **`[retained]`** — still there and rightly so.

**Where an entry is about a named function or query, `retained` also means something calls it.**
Present-and-uncalled is `should have been cut`, however alive the code looks — counted with a
positive control.

---

## Your documents reaching the server

### #1 Linking a project now either works or tells you it failed

**2026-08-15 02:16.** The daemon sends `{ type: 'source-bindings-set', source_bindings: … }` when you
link a project, and the server records them and replies `{ ok: true }`. If that reply does not
arrive, the daemon **unbinds and fails the link**:

```
<project> was not linked: its source binding could not be registered
```

Before, the binding registered on the daemon side and waited for a reconnect to reach the server, so
a project could be linked on one side and unknown on the other. `bin/fleet-daemon.mjs`,
`server/unified-server.mjs`. No reason recorded. `2f6d4b90b`, `sync-control-plane-build`

### #2 [retained] When an agent edits your paper, the record now says which instructions it was running

**2026-08-15 17:17.** New `configuredAgentPreambleRef(agent)` reads `agent.metadata.chatPreamble` and
threads a `preambleRef` — document and version — through source edit activity. Nothing was carried
there before. No reason recorded. `594688d9c`, `manual-preamble-wire`

### #3 An Overleaf edit now reaches the copy on your machine

**2026-08-15 21:20.** Replica targets are now retained across an external pull, so the copy of the
project on a linked machine gets a **pending** source-update command. Before, an edit that arrived
from Overleaf updated the server and told nobody — the test covering it is called
`a-remote-pull-tells-nobody-test.mjs`.

Adds `setSourceBindingTargetProvider` to `server/routes/projects.mjs`, changes five lines of
`server/lib/overleaf-sync.mjs`, and adds a 262-line repair script
`bin/repair-source-replica-target.mjs`. No reason recorded. `f450b989e`, `fleet:ce75215d`

### #3b [should have been cut] A one-off repair script from that fix is still in the tree, and nothing runs it

**Ruled by `strip-old-sync`, 2026-08-19.** The same change that made an Overleaf edit reach your
machine also added `bin/repair-source-replica-target.mjs` — 262 lines, executable, still in `main`'s
tree four days later.

**Nothing invokes it.** Its only other mention in production is a comment at
`server/lib/overleaf-sync.mjs:492`. It was a one-off repair for a bug that was fixed at the same
time.

**It is listed separately from #3 on purpose:** #3's own change is live and the strip builds on it,
so a single mark on that entry would tell you the wrong thing about this half. `f450b989e`,
`fleet:ce75215d`

### #4 [cut] Files your paper does not reference are synced as part of it again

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

### #5 A file deleted in Overleaf now disappears from your project on any check, not just the first

**2026-08-15 01:44.** `server/lib/overleaf-sync.mjs` replaces `missingRemoteSourcePaths(…)` with
`completeRemoteDeletedPaths(deletedPaths, previousManifest, remoteManifest)`, which combines the
files git says were removed with files the project still claims that are already gone from Overleaf.

Before, that second kind was only reconciled on the **first** snapshot of a remote; an ordinary
check left them in place. The test renamed from *"initial remote snapshot explicitly deletes prior
source absent upstream"* to *"ordinary remote poll deletes both git removals and prior-authority
files already absent upstream."* No reason recorded. `0488cbac8`, `sync-control-plane-build`

---

## Agents: waking, dying, and being found

### #6 [retained] Deleting an agent now also removes how the fleet reaches it, and waking one asks that first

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

### #7 [retained] An agent that fails to wake is now always marked dead

**2026-08-15 03:24.** Before, reanimate marked an agent dead on wake failure **only if it had no
daemon route** — holding a route kept it out of the dead state:

```js
const currentRoute = await fleetStore.getAgentDaemonRoute?.(before.id)
if (!currentRoute) { await fleetStore.markDead(before.id); … }
```

Now `markDead`, `markAgentNotAlive` and `broadcastState` run unconditionally.
`server/unified-server.mjs`. No reason recorded. `37bf5ad3b`, `lifecycle-reanimate-owner`

### #8 [retained] Waking an agent no longer falls back to its machine name, so some can no longer be woken

**2026-08-15 04:28**, six hours after the lookup above was added. The expression became:

```js
const daemonKey = ownerRoute?.daemon_key || null
```

Still current at `server/unified-server.mjs:1118`. An agent with no owner route but carrying a
`daemon_key`, or a `machine_id` and `env_name`, was reanimatable through those and is not now.
No reason recorded. `4c2b7fd60`, `lifecycle-reanimate-owner`

### #9 [retained] A machine can now report which of its agents are gone, so they can be cleared out

**2026-08-15 18:18.** The daemon protocol gains `agent-liveness-snapshot`, carrying
`running_agent_ids`, `absent_agent_ids`, `snapshot_complete`, `daemon_boot_id`, `report_seq` and
`report_reason`. An agent a daemon reports absent in a sequenced, authoritative snapshot can be
retired. Adds 16 lines to `server/lib/fleet-store.mjs` and a new method to the RPC allowlist in
`server/lib/fleet-store-methods.mjs`. No reason recorded. `702fb7e2a`, `fleet-ops-manager`

---

## Message delivery

### #10 [retained] When an agent is woken because a notification failed, the log now says so

**2026-08-15 01:50.** New `observeNotificationFailure` hook: `daemon/wake-core.mjs` calls it when a
wake carries `params.notification_failure`, and `bin/fleet-daemon.mjs` supplies one that logs

```
wake fallback for <agent> after notification failure: channel=… reason=… deadline_ms=…
```

Before, that path produced no record at all. No reason recorded. `6a6545ed4`, `fleet-delivery-owner`

### #11 [retained] Messages you type in a terminal are still recognised as coming from one

**2026-08-15 02:26.** One production line, in `mcp-server/fleet-tools.mjs`:

```diff
-  if (data.metadata?.source === 'terminal') return;
+  if (data.metadata?.via === 'terminal') return;
```

This is the consumer half of splitting `metadata.source` into `via` and `source`. **Without it the
check would have kept compiling, kept running, and silently stopped matching anything.** The rest of
the commit is tests, including a two-writer interleave over the daemon wire. No reason recorded.
`c2cc1564f`, `classroom-demo-student`

### #12 [retained] A message that fails for a temporary reason now retries forever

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

### #13 [cut] A bot's start-up settings became fixable, but not while it was running

**2026-08-15 01:52.** `cli/tlda.mjs` gains `repairExistingBot` / `repair_existing_bot` (+46 lines),
mapped to `replace_launch_recipe` in `daemon/mint-core.mjs`. With it set, the recipe is written
through `store.updateLaunchRecipe(id, …)` rather than `store.setFact(id, 'launch_recipe', …)`, and
the mint throws:

```
mint <id> bot recipe repair refused: existing harness process is still live
```

**Marked `[gone]`: `0b01a218e` removed all of it two and a half hours later.**

No reason recorded. `298ff6617`, `fleet-ops-manager`

### #14 [retained] Two and a half hours later, bot start-up settings stopped being fixable again

**2026-08-15 04:28.** The parameter, the `updateLaunchRecipe` branch and the live-process refusal all
go. The mint always calls `store.setFact(id, 'launch_recipe', …)` and **always reuses a live existing
process**. Across the four days the net change is nothing, plus a guard that existed for two and a
half hours of it. No reason recorded. `0b01a218e`, `fleet-ops-manager`

---

## What the app shows about a document being edited

### #15 [cut] The record of who edited what stopped being re-read from the start every time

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

### #16 [cut] The “who is editing this” line stopped reading the whole history once a second

**2026-08-17 16:43.** `/:name/source-activity` had answered with
`readEditEvents(name, { limit: Infinity })` — a full synchronous read and `JSON.parse` of an
append-only log, on the main thread, **once per second per open source file**, to render one line of
text. It was replaced by `lastSourceFileChange()`: one row via `ORDER BY id DESC LIMIT 1` over a new
partial index. `1cda18c10`, `bhief-of-staff`

### #17 [retained] The duplicate copy of every edit was deleted

**2026-08-17 16:55.** The daemon already tailed each session JSONL and the server stored every
activity with `fleetStore.share(activity)`. Two lines later, the same activity was written back out
to **another JSONL**, storing `fleet_activity_event_id` — the primary key of the row it was
duplicating — beside the duplicate. `server/lib/edit-events.mjs` and
`server/lib/edit-activity-projector.mjs` are deleted, and neither is on `main`. `4fc9005f0`, `bhief-of-staff`

### #18 [cut] A check now catches anyone building that duplicate again

**2026-08-17 17:14.** `bin/no-second-ingester-test.mjs`, present on `main` and wired into
`npm run lint`. A second guard added in the same commit, `bin/sync-io-guard.mjs`, was deleted 25
minutes later as blind: it patched `fs` on the namespace object, which an ESM named import never
sees. `4117363f0`, `bhief-of-staff`

### #19 [retained] The count of calls that freeze the server gained one — and deploying never checks it

**2026-08-17 17:22.** `bin/sync-on-event-loop-guard.mjs` now budgets
`server/lib/source-room-daemon.mjs: 1`, for a `spawnSync` added on 2026-08-12. The budget on `main`
totals nineteen synchronous calls across six server files.

**That guard runs in `npm run lint`. `scripts/live-deploy.mjs` — the wrapper that puts code on your
box — runs only `npm run build`.** `.github/workflows/release.yml` runs both. So the check exists,
is correct, and nothing on the path that ships invokes it. `65ffe50c4`, `bhief-of-staff`

### #20 [retained] The “who is editing this” line stopped asking the server at all

**2026-08-17 22:13.** `BuildProgressPill` derives it from delivered events
(`src/pills/source-activity-from-events.ts`) instead of polling. No client calls
`/:name/source-activity` on `main`, and the route is gone. `879173af6`, `bhief-of-staff`

### #21 [cut] Left behind: a lookup nobody uses, still costing every save

`lastSourceFileChange()` still exists at `server/lib/fleet-store.mjs:5256`, with an SQL comment at
`:487` saying the index serves it — and **nothing calls it.** It is not in the
`fleet-store-methods.mjs` RPC allowlist either, so it is not reachable indirectly. Its partial index
is still maintained on every write for a query nobody runs.

---

## Chat

### #22 [retained] An image in chat no longer breaks when the app does not expand it, and old messages still work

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

### #23 [cut] The app stopped writing its own merge over the file you are editing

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

### #24 [cut] A file you are editing no longer gets conflict markers written into it

**2026-08-17 06:39**, sixteen minutes before #23 and the same class of thing.
`daemon/source-materializer.mjs` deletes `conflictText()`, which built a buffer of
`<<<<<<< local checkout`, your bytes, `=======`, the accepted bytes, `>>>>>>> accepted source` and
wrote it to disk — and `textBuffer()`, the check that decided a file was safe to do that to.

**So the materialiser no longer edits a file whose owner is in it.** No reason recorded.
`7c13e1052`, `bhief-of-staff`

---

## The server's own database

*Appended after #22, same reason as above.*

### #25 [should have been cut] Why one index exists is now written next to it

**2026-08-17 07:51.** A comment was added to the schema in `server/lib/fleet-store.mjs` recording
what the pending-edit-activity index is for: `pendingEditActivities()` had no index it could use, so
it scanned the whole events table — the largest one — evaluating `json_extract` twice per row with no
`LIMIT`, **on every accepted source change.**

The comment records what that did: it wedged the single store worker for two minutes at a time while
the main thread stayed healthy, **so every store call behind it — login, fleet-search, chat — timed
out while every aggregate measure said the server was fine.** Observed at queue depth 61 with this
method at the head and its elapsed time still climbing past 118 seconds. `4a051ab77`, `bhief-of-staff`

**Re-marked `should have been cut` after you asked what `pendingEditActivities` is for. Nothing
calls it.** Three occurrences on `main`, whole tree: the RPC allowlist entry at
`server/lib/fleet-store-methods.mjs:191`, this comment, and the definition at
`server/lib/fleet-store.mjs:5259`. **No production caller anywhere.** Positive control: `retireTask`
returns four files with the same query.

**So the 77-second freeze was real and the function it froze on has no consumer.** #43 added an index
to make a query nobody runs faster; this entry documented why that index exists.

### #26 [retained] Unresolved merge markers that had been committed into the schema were removed

**2026-08-17 08:10**, nineteen minutes after #25 and cleaning up after it. The commit that added that
comment left a git conflict in the file — literal `<<<<<<< HEAD` and `=======` lines, with the
comment present twice. This removes 18 lines: the markers and the duplicate copy.

**Nothing was lost.** The explanation survives on `main` at `server/lib/fleet-store.mjs:488`, and the
commit adds no lines at all — it is a pure deletion. `950a922e2`, `bhief-of-staff`

### #27 [retained] Sending fleet state stopped making one database round-trip per agent

**2026-08-17 04:12.** `_broadcastStateNow` looped over changed agents calling
`fleetStore.getAgent(id)` once each, and every one of those crosses to the store worker. Under churn
that serialised N round-trips behind every other store read. It now makes one bounded
`getAgentsByIds(pendingIds)` call and reads from the resulting map. `93c83710b`, `bhief-of-staff`

### #28 [retained] A batched read of agents returns the same information as reading them one at a time

**2026-08-17 04:16**, four minutes after #27 and required by it. `getAgentsByIds` had been building
its own narrower query than `getAgent` — no `agent_daemon_routes` join and neither runtime subquery.

That was survivable while it only fed callers wanting a name, and **silently wrong the moment it
stood in for `getAgent`**, which #27 had just made it do: without `runtime_open_status` every agent
hydrates as **HIBERNATING**, and without the route join there is no daemon route to project. Both
queries now select the same row shape. `2850506a5`, `mini-maintenance-pm`

---

## Messages

*Appended after #22, same reason as above.*

### #29 [retained] A message id you are given can now be read back

**2026-08-18 01:18.** The number the system hands out everywhere — `id:2923649` in `inbox()`, what
`chat()` returns, what `approval_id` and `amend_id` take — had no read path. This adds an
`event-by-id` request that takes a positive integer `event_id` and returns the event, or `null`.

As the comment puts it: that id *"is only a real reference if it can be read back. This is the
read."* `ed300a58c`, `msgid-reference`

---

## Records the server keeps about what happened

*Appended after #29. Append-only, so these sit here rather than beside related earlier entries.*

### #30 [retained] A permission prompt answered by the machine now leaves a record — it never did before

**2026-08-17 07:39.** When a prompt appears in an agent's terminal, `detectPrompt` classifies it two
ways: `surface`, meaning tell a human, or `auto-accept`, meaning **the daemon presses the key itself
on the agent's behalf** and reports that it did.

The server had a handler for the first and **no handler at all for the second, from 2026-05-19 —
when the sender was added — until this commit.** So for three months the branch that asks a human was
durably recorded, and **the branch that acts without one left no trace anywhere.**

This adds the missing case, so an auto-accepted prompt is recorded like the other kind. **The change
is the good news; the three months are the finding.** No reason recorded beyond the code comment.
`0e030ff17`, `history-integrity-pm`

### #31 [retained] The task table was documented as a rebuildable cache, and it is not one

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

### #32 [retained] Loading the app stopped opening every saved version of every project just to count them

**2026-08-18 01:18.** Every project keeps a history of saved versions. Two facts about that history
are shown per project — **how many versions there are, and when the oldest one was** — and the app
asks for all of them together when it loads (`POST /history/shadow/changelog/batch`, up to 500
projects at a time).

**To get those two numbers it used to read every version of every project, in full**, including each
one's message text — then throw all of it away except the count and the oldest. Measured on the live
volume that day: **758 project histories**, and for a large one, 951 versions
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

### #33 [retained] An empty function and the test that proved it did nothing were deleted

**2026-08-17 20:07.** `scheduleSubscriptionWakes()` had a body consisting only of a comment — observer
subscriptions keep messages discoverable but never create turns, so the function did nothing. It and
its test are removed. **No runtime behaviour changes**, which is the point of the entry: there was
nothing there to change. `3193e0c36`, `bhief-of-staff`

---

## Switches and levers

*Appended after #29.*

### #34 [cut] A switch to turn the working-copy mirror off was added, and nothing could ever set it

**2026-08-17 15:40.** `PATCH /:name/mirror-paused` was added so a project could stop the mirror
writing the server's copy into your working directory. **No client ever called it.**

`git log -S "mirror-paused" --all` returns three commits: the one that added the literal, the one
that removed it, and a branch copy of the removal. **A caller would have appeared as a fourth.**

**Marked `[gone]`: `c16e8472a` deleted the route with the build-era mirror**, and `main` carries no
`mirror-paused` in `server/routes/projects.mjs`. No reason recorded. `60bac395d`, `bhief-of-staff`

### #35 A mirror that lost its reply used to wait forever; now it gives up and retries

**2026-08-17 13:37.** The mirror was sent with a durable sender chosen so a dropped connection would
retry — but it passed no timeout, and `attemptTimeoutMs` defaults to `null`, so **each attempt waited
indefinitely. An attempt that never ends never fails, so the retry never ran.**

What that cost, from the commit: on 2026-08-17 a daemon received a mirror at 17:25:50, did the whole
job in two seconds, committed it and logged `mirrored <project>@edc2989`. **Its reply was lost in a
reconnect. The server waited on an attempt with no deadline, the build worker waited on the server,
the queue never released, and a mirror that had succeeded was recorded as "no daemon accepted the
mirror."**

Bounding the attempt is what makes the existing retry reachable. On `main` the values are
`MIRROR_ATTEMPT_TIMEOUT_MS = 60000` and `MIRROR_TOTAL_DEADLINE_MS = 150000`
(`server/unified-server.mjs:1529`), passed at `:1535` and consumed at `:1413`. No reason recorded.
`1c0ba3aff`, `doc-sync-pm`

---

### #36 [record, not a change] Two things in this file became gone while it was being written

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

### #37 [should have been cut] The LaTeX dependency detector is still in the tree and nothing uses it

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

---

## More changes, 2026-08-15 onward

*Written by `agent-x3kj`, marks measured by whether the strip's own diff (`merge-base..387de3255`) removes the code.*

### #38 [retained] A message you typed into a terminal before 2026-08-01 no longer shows that it came from one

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

### #39 [retained] You can now record a session in the app, keep it private, and publish part of it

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

### #40 [retained] A linked Overleaf project stopped being able to delete files it had never seen

**2026-08-16 19:59.** This is the one that explains the 461-to-7 collapse, and the commit says so
plainly — the mechanism was *"executing exactly as written, not a bug in the sense of code diverging
from intent."*

**What it used to do.** When a pull came in from Overleaf, the server worked out what to delete by
diffing the remote's tracked files against the **whole project's** authority manifest. Anything in the
project that this remote did not have got deleted. But the manifest holds paths from every route into
the project — a local push's directory walk, a different remote — and a remote has no knowledge of
those. So **any linked remote could delete content it had never introduced**, simply by not having it.

The commit names the cost: *"the 461-to-7-file collapse was this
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
ruling out the tighter alternative: one project had 33 git-tracked files against 107 untracked and another 7 against 22 — so a
git-tracked-only manifest would have dropped most of both.

---

**Still running, and out of spec since you ruled on it this morning.** Established by `agent-tx07`
against the design; the ruling postdates the design document.

Your words, 06:15–06:16 EDT: **"Overleaf is another fucking working copy with another fucking daemon"**,
with a closed list of two allowed differences — how conflicts are resolved, and that pull and push happen
on the server. **`overleafSourceManifest` is neither of those.** It is stored on the project record to
answer *what does this checkout hold*, and `refs/tlda/shadow/HEAD`, `refs/tlda/applied/<bindingId>` and
`refs/tlda/materialized/<project>` already answer that for every other participant.

**So the mechanism this entry repaired is slated for deletion — and it is what runs today**
(`server/lib/overleaf-sync.mjs:527`, `:633`, with the deletion arithmetic at `:529-551`). The fix is real
and the collapse it stopped was real; the thing it fixed is a special case that the design says should not
exist. `a9074bc8e`, `fleet:74f83659`

---

## Minting agents, and the duplicates

### #41 [retained] Three ways the fleet reported a failure that had not happened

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

### #42 [retained] The shadow agents with the almost-right names were one mint being run twice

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

### #43 [should have been cut] Your server froze for 77 seconds doing one query. It was fixed with an index — and twelve hours later the last thing that ran that query was deleted

**2026-08-17 04:26.** One query was freezing the whole server: **76,698 ms for 1,769 rows**, measured on
the testing box, blocking everything else the entire time. Nothing else could be answered while it ran.

**The fix worked and is five lines.** `pendingEditActivities` was scanning the whole events table with
three `json_extract` calls per row and no index it could use; this adds a partial index matching the
query's own `WHERE` clause, the same shape as the two above it. It is
`idx_events_pending_edit_activity`, at `server/lib/fleet-store.mjs:483`.

**Then the caller went away.** At **16:55 the same day** — twelve hours and twenty-nine minutes later —
`4fc9005f0` deleted `server/lib/edit-activity-projector.mjs`, and its line 63 was **the only thing in the
codebase that called this query**. That commit is already in this report as entry **#17**, where it reads
as a clean removal of a duplicate — which it was. **This is what it also did, and #17 does not mention it.**

**So the state now, on `main` and after the strip, is an index maintained on every single write for a
query that nothing calls.** The method survives, its RPC allowlist entry survives, the index survives, and
the only remaining mentions are the definition, the allowlist line, and the comment explaining why the
index exists:

```
server/lib/fleet-store-methods.mjs:191:  'pendingEditActivities',
server/lib/fleet-store.mjs:469:      -- pendingEditActivities() had no index it could use, so it scanned the
server/lib/fleet-store.mjs:5259:  pendingEditActivities(project = null) {
```

*(Positive control: the identical query for `getAgentsByIds` returns real call sites in
`filter-subscriptions.mjs` and `fleet-store-client.mjs`, so the absence of callers is a fact about the
tree and not a broken search. One caveat I will not overstate: the method is in the RPC allowlist, so it
is **reachable** by name over the store RPC — but nothing anywhere names it.)*

**This is the same thing as existing entry #21**, which found `lastSourceFileChange` maintaining a partial
index for a query nobody ran. **That one was deleted** by `35143d4e7` — recorded in entry #36. **This one
was not, and is still there.**

**Entry #25 is now describing something that no longer happens.** #25 (`4a051ab77`, 07:51 the same
morning) added the comment explaining why this index exists — written nine hours before the caller was
deleted, and still sitting at `server/lib/fleet-store.mjs:469` asserting the justification. `ed52460f1`,
`bhief-of-staff`

---

## How your paper's history is stored

### #44 [retained] A new way of storing revisions that does not keep a whole copy of your paper each time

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

### #45 [retained] The server stopped holding every document anyone had ever opened

**2026-08-17 07:23.** **Every document anyone opened stayed in memory forever.** Not the ones in use —
every one, since the process started. On 2026-08-17 the testing server sat at a **1.9 GB floor on a 3.9 GB
machine with no swap**, 97% of it anonymous, with 5,914 projects on the box, and **only a restart brought
it down.** So yes: documents can now go back to disk when nobody is in them, and that is the change.

The mechanism: the `rooms` map was unbounded for the life of the process — an entry left it only by being
replaced or by a full shutdown.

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

### #46 [retained] A mint that failed to bind stopped creating a new empty agent every 30 seconds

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

### #47 [should have been cut] Calling an agent "wedged" now leaves a trace; nothing still receives the verdict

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

**Marked `should have been cut` by Skip's own ruling while reading this entry — *"Yeah. Okay.
Should have been cut."*** The logging this commit added works and is retained; **what it observes is
dead in both directions.** Nothing in `src/` receives the verdict, and the only path that could clear
one is fed by an event with no sender. The commit declined to repair it and said the decision belonged
to whoever took it; nobody did.

### #48 [cut] The last thing that could have reloaded your tab is gone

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

### #49 [retained] One retried request stopped doing the work twice — for all 82 kinds of request, not just the two already patched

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

### #50 [should have been cut] The agent rows in your panel that showed no model can now say what they are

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
existed with no model and the daemon held the answer.

**Why the mark is `should have been cut`, and it is about the script rather than the fix.** The server
handler is live and used. `scripts/backfill-agent-models.mjs` is a **127-line one-off that has already
run**, and it survives the strip — 5 occurrences at `387de3255`, the same as on `main`. **The only mention
of it anywhere outside its own file is an allowlist entry at `bin/websocket-boundary-guard.mjs:139`, which
is not an invocation.** Nothing runs it. *(That allowlist hit is its own positive control: the grep does
find the path, so the absence of a caller is a fact about the tree and not a broken query.)* Same shape as
the 262-line repair script in entry #3b. `8687158d6`, `panel-model-row`

### #51 [retained] You can now ask the server how many documents it is holding in memory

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
zero, and that a genuine zero still reports as zero.

**One small piece of residue, and it is the function this commit is about.** The fix added a **new**
function, `roomResidency()`, and left `listActiveRooms()` — the one the commit opens by saying already
existed and was never surfaced — **still unsurfaced.** It is imported into `server/unified-server.mjs:74`
and **never called there**; only tests call it. So the dead import the commit was written about is still
dead, beside the live replacement. *(Positive control: `roomResidency` returns a real call site at
`server/unified-server.mjs:4269` from the identical query.)* `6bd604eeb`, `mini-maintenance-pm`

---

## Your edits reaching the server

### #52 [retained] A project whose sync got stuck stopped silently dropping every edit after it

**2026-08-17 12:02.** After two stale-base rejections a project entered `blocked`. From then on `prepare()`
returned null for **every later payload**, and a single `log.warn` was the only trace. **Terminal until
the process restarted.**

The commit says what that did to you that day: *"Skip's paper spent hours there today while the server
crawled forward through his history one old snapshot at a time, because the retry re-sent the bytes
captured at first send rather than reading the file again."*

Now a block re-arms the file paths and retries on a bounded 2s→30s backoff, **and the flush re-reads
current disk bytes, so an older queued write can never overwrite a newer edit.** Edits during the backoff
coalesce into one resubmit, one in flight per project. The block surfaces as a critical daemon-warning —
the supported per-doc status path, so it reaches the SyncErrorPill and survives a reconnect — and a clean
submit sends `daemon-sync-ok` to lower it.

**One behaviour change to be aware of:** a stale-base rejection no longer also raises
`source-change-rejected`. It is contention the daemon recovers from, *"and warning on every rejection is
how a recoverable base collision came to read as a failed save."* Non-stale-base rejections still deliver
that warning, and the test holding that side passes unchanged.

**Two things about its provenance are worth reading, because both are honest about limits.** It is a port
of work written 2026-07-23 with tests and **never merged** — and *"three of the four faults it fixes were
re-derived independently today from live evidence, by three people, none of whom knew it existed."* That
is `AGENTS.md` §"Look for what broke it" happening to four people at once.

And it is a port rather than a cherry-pick because the file moved 533 lines under it. Where the July tests
could not be honoured, they are adapted **with the commit that invalidated them named in a comment** —
including a refusal worth quoting: `sync()` no longer pushes on connect, and *"restoring a connect-time
replay of every project's source to make an assertion green would have been the worst kind of green."*

**Not fixed, and said rather than hidden:** the fast one-shot retry still carries the bytes captured at
first send — only the self-heal path re-reads. *"So the stale-byte replay is narrowed to a single hop
rather than eliminated."* `daemon/source-sync.mjs`.

---

**This entry still matters to the new sync code, and not in a good way — the app tells you something
false.** Established by `agent-tx07` against the design and verified here at `fb6ef0a56`.

**The retry machinery is reached from the new path**, not only the old one. Both failure branches of
`proposeOverHttp` call `deferBlockedProject` — `daemon/source-sync.mjs:274` on a refusal and `:278` on a
throw — which raises the warning and starts the 2s→30s backoff this commit added.

**One of the things that reaches it is a conflict, and a conflict is not something retrying can fix.**
`daemon/source-push.mjs` returns `conflicted` in exactly the case its own comment describes:

> *"two people changed the same lines and the markers are in the file. Proposing now would pick a side
> silently, which is the failure the merge exists to prevent — **so the change stays here, with the
> person who can resolve it.**"*

**And this is what you are told when that happens** (`daemon/source-sync.mjs:556`):

> *"Source edits are paused: **the document base changed on the server** (another editor or machine).
> Your edits are **queued and retrying automatically — nothing is lost**."*

**Every clause of that is wrong for a conflict.** The base did not change, it conflicted. Nothing is
retrying toward a resolution, because retrying cannot produce one. And *"nothing is lost"* is true only
of the bytes on your disk — **the edits will never land until you resolve the markers, and the message
does not tell you to, or that you are the one who has to.** Your paper sits paused, reassuringly.

**The self-heal in this commit is right for contention and wrong for conflict**, because it treats one
permanent condition as if it were the transient one. This is on `agent-tx07`'s conformance list as a
live defect against the design. `485bb115e`, `doc-sync-pm`

### #53 [retained] The state where every build stopped and no restart fixed it

**2026-08-17 13:06.** A build could wait without limit on the server, and the server could wait without
limit on a daemon. Neither had a deadline, **and the two compose into a state no restart clears.**

The mirror fans out to every connected daemon and waits for all of them, using the durable sender —
chosen deliberately to ride out a reconnect rather than throw a short timeout. **A key with nothing behind
it never answers, so the fan-out never settles.** The build worker awaiting it never exits; the slot is
released only in the queue's `onExit`, so it is never released, and every later build is answered
`already-building` → `superseded`.

**What that did on 2026-08-17, and it is the part to read:**

> that left Skip's render **five hours stale** and survived killing the worker (a dead process does not
> run `onExit`), restarting the daemon (a new connection does not remove the stale key), and restarting
> the server (a build starts by itself ~30s after boot and re-wedges the queue). **Every reset failed
> because none of them touch the thing doing the waiting.**

Two deadlines, both placed on the **waiting** side rather than the sending side: the build worker's
`callParent` now rejects if the server does not answer, and the mirror fan-out races each key and records
a late daemon as `declined`. The send itself is not aborted — it is durable and idempotent, so it may
still deliver — and `mirrored.length === 0` remains a failure, **so a timeout cannot become a quiet
success.**

**The detail the commit flags as load-bearing rather than style:** neither timer is `unref`'d, because an
unref'd timer does not hold the event loop open — so when the hung send is the *only* outstanding work the
deadline would never fire, **which is precisely the case it exists for.**

Live on `main`: `MIRROR_KEY_TIMEOUT_MS` at `server/lib/shadow-mirror-rpc.mjs:32`,
`TLDA_BUILD_RPC_TIMEOUT_MS` at `bin/build-worker.mjs:53`.

**It scopes its own claim** — it does not stop a daemon becoming unreachable and does not explain the
build that starts by itself 30 seconds after boot. *"It stops one unreachable daemon from being able to
stop every build on the server."* `61ee6f1f7`, `doc-sync-pm`

### #54 [retained] The same author, next day: those deadlines were too short, and a working mirror was being reported as refused

**2026-08-17 14:13.** The author of #53 came back and said the numbers were wrong, and **why they were
wrong is the reusable part**: *"I sized them by measuring the payload — a 450KB bundle that transfers in
under a second — and never by what the operation is allowed to take."* The daemon's mirror grants itself
roughly **50 seconds** of sequential git work by its own code. The server was allowing **10 seconds** per
attempt.

Measured that day, quoted from the commit:

```
18:02:36  build starts, phase=mirror
18:03:11  server: RPC timeout after 4998ms (op=mirror-shadow-ref)
18:03:15  daemon: mirrored <project>@edc2989 into /Users/skip/work/...
```

Three attempts abandoned, one mirror completed, ~35 seconds end to end. **Nothing was lost and no ack was
dropped** — the client gave up before the operation it called was permitted by its own code to finish, and
reported *"no daemon accepted the mirror"* for a mirror that was still running and then succeeded.

The four numbers are one budget and each layer must outlast the layer it waits on — build worker 240s,
fan-out per key 180s, durable total 150s, durable attempt 60s, over the daemon's ~50s. **They live in
three files, which is how they drift one at a time**, so `bin/mirror-timeout-budget-test.mjs` asserts the
ordering and the floor. It fails on the old value, so it would have caught this.

**The cost is stated rather than hidden:** a daemon that is genuinely gone now holds a build slot for up
to 180s instead of 30s. Bounded, where the fault was unbounded — and the commit says the real fix is not a
shorter timeout but the daemon acking receipt immediately and reporting completion separately, *"so 'slow'
and 'absent' stop being the same signal. That is a design change, it needs review, and it is not this
commit."* **That design decision is still open.**

**And the budget I sized is itself the thing you ruled against at 04:59.** `agent-tx07` confirms this is
on the new path — the fan-out is an accept effect now — but the two numbers are still written as
`process.env.X || 60000` literals at `server/unified-server.mjs:1530-1531`. **That is the magic-number
class entry #35 is about**, sitting inside the commit that made the timeouts correct. Getting the
arithmetic right and leaving the constants hard-coded are separate things, and only the first was done
here. `316b19f67`, `doc-sync-pm`

### #55 [cut] A switch to stop the mirror overwriting your committed work — the whole mechanism it guarded is now deleted

**2026-08-17 15:31.** Twenty-six lines adding `mirrorPaused` to `server/lib/build-runner.mjs`.

**The defect it addressed was real and is the clearest "invisible" case in my batch.** The build mirror
committed the server's *shadow* content into the working copy's HEAD. While the server was **behind** the
working copy it re-applied that stale content on every build, so committed work the shadow lacked silently
left HEAD. In the commit's words: *"Disk is never touched, which is exactly why nothing surfaces it: `git
log` shows the work landed and `git show HEAD:file` shows it gone."*

On 2026-08-17 **four mirror commits took the same two changes out of that project's HEAD** — a compactness
argument and two proof headings — and another agent restored them by hand **twice**. It does not converge:
the mirror is stale because the render is wedged, and re-applies its stale copy on every build.

**Marked `[cut]`: `c16e8472a` (2026-08-18 04:11, `actual-versioning`) deleted the build-era mirror and
this switch with it.** Mirroring moved to the accept path, and the comment left at
`server/lib/build-runner.mjs:1690` explains why the switch went rather than being kept:

> *"Deleting it also removes the damage `mirrorPaused` existed to prevent… The accept mirror commits the
> accepted revision, which IS the head — so it cannot be stale by construction."*

**A method note, because I nearly got this wrong.** `git grep -c mirrorPaused main` returns **1** for
`build-runner.mjs`, which reads as surviving. **That single hit is inside the comment above.** The code is
gone. **Counting grep hits without reading them would have produced a false `[retained]` here**, and the
same one hit appears at the post-strip sha, so the trap is identical in both trees.

**This is the other half of existing entry #34.** #34 covers `60bac395d`, the `PATCH /:name/mirror-paused`
route added nine minutes after this commit that no client ever called. **This is the lever; #34 is the
route that would have set it.** Neither survives.

**One flag on the stated reason.** The commit says *"Skip's standing order tonight was to be able to switch
sync off for a project rather than let it take the app down with it."* **That is the author's account of
your order, not a citation** — no message or timestamp is given and I did not find one. The defect it
describes is independently checkable and real.

**Post-strip check:** `mirrorPaused` still returns one hit at `387de3255`, and it is the same comment —
`server/lib/build-runner.mjs:1698`. The code is gone in the stripped tree too. `b3f6b88d1`,
`bhief-of-staff`

---

## A guard that was built, armed, and deleted in 25 minutes

### #56 [cut] The guard from entry #18 was finally connected to the server

**2026-08-17 18:45.** Entry **#18** covers `4117363f0`, which added a guard meant to catch synchronous
file reads happening while the server is answering a request — and **said in its own message that it was
not wired into the server.** Another agent pointed out that it therefore could not fire against any real
traffic, *"which is the whole difference between a guard and an ornament."* This installs it.

Installed behind `TLDA_SYNC_IO_GUARD=1`, **and the middleware itself is not added unless the flag is on**,
so production pays nothing — *"patching `fs` in production would turn a latency bug into an outage, which
is a worse trade than the bug."*

The test drives a real express app through a real HTTP request into a handler that calls `readFileSync`.
The commit says why that shape and not a cheaper one: *"`whileServing` working and the guard working
proved neither is connected to express; only this crosses that boundary."* That is §"Prove the wire" again.

**And it reports what arming it revealed rather than softening it:** with the flag on it throws on
`GET /api/projects`, because that route reads every project's lifecycle journal synchronously — **172
journals, 130 MB measured on the live volume.** *"That is the finding, not a reason to soften the guard."*
**Entry #61 below is the repair for it.**

**Marked `[cut]`: `02716242a` deleted the whole guard 25 minutes later** — that is entry **#60** below.
`TLDA_SYNC_IO_GUARD` returns zero on `main`. *(Positive control: `app.use` returns 14 hits in the same
file, so the grep reaches it.)* `7dc160471`, `bhief-of-staff`

---

## Notes in the code, and one rule added to AGENTS.md

### #57 [retained] A new rule in AGENTS.md: an out-of-date note is as misleading as out-of-date code

**2026-08-17 18:58.** A review had flagged two commits as contradicting recorded behaviour. **Both were
the repairs** — each note described the behaviour *before its own fix*.

`AGENTS.md` already said not to reason forward from current code toward *"this was never built."* **It had
no name for the same mistake running the other way:** reasoning forward from a durable note toward *"the
current code is wrong,"* when the note is what expired. The commit's observation about why that one is
easier to make: *"it feels like diligence, and two of tonight's flags were it."*

**The tell is identical in both directions — a claim about behaviour with no date on it** — and the check
is cheap: find the commit that last touched the mechanism and read its message before trusting either the
note or the code. This added 35 lines to `AGENTS.md`, live on `main` around §"Look for what broke it".

**And the same commit fixes an instance of it.** A comment in `server/lib/fleet-store.mjs` justifying why
a route survives an agent's death said `setAgentDaemonRoute` is *"called from exactly one place in the
server, at mint."* **`main` has two, neither at mint** — the login path and the agent-route handler, both
added after the comment was written. *"The conclusion still holds; the reason given for it does not, which
is precisely the shape that misleads whoever reads it to decide something adjacent."* Corrected in place
as an erratum rather than quietly rewritten. `216789abf`, `bhief-of-staff`

### #58 [retained] The correction in #57 was itself stale within the hour

**2026-08-17 19:00, two minutes later.** The erratum #57 had just added cited the two call sites **by line
number**. Those line numbers were already wrong: `7dc160471` (#56) had shifted them 19 lines by installing
the sync-IO guard, *"so the erratum disagreed with the review that produced it before either had been read
twice."*

*"A line number is a claim with no date on it"* — the same failure as the section its own parent commit had
just added. Fixed by citing the commit and **what the call site is** — the login path, the agent-route
handler — *"neither of which moves when someone inserts a middleware."*

**Ten lines, and it is in this file because it is the smallest complete example of the pattern:** the fix,
the fix's own instance of the bug it names, and the correction, inside eighteen minutes. `7e614cfe0`,
`bhief-of-staff`

---

## What the app shows about a document being edited (continued)

### #59 [cut] The editing indicator was pushed instead of polled — then that push was replaced too

**2026-08-17 18:42.** `BuildProgressPill` polled `/:name/source-activity` **every 1000 ms, one timer per
open source file**, for a question that only has a new answer when an agent starts or stops editing. Entry
**#16** had made each of those requests cheap; it did not touch the caller, *"so the poll is still running
once a second per file."*

This makes the server announce the edges it already knows — an edit starting, a turn ending — broadcast
`signal:source-activity` on the doc room, and the pill subscribe.

**Three details it names as places this could have been wrong, and they are good ones:**

- **Expiry had no caller behind it.** An editor entry ages out after five minutes, and under polling
  nothing had to fire — the next reader swept it. **A subscriber is told nothing by a sweep that never
  runs**, so an unref'd timer per active edit announces the expiry.
- **The last-changed fields are written by the caller *after* the record function returns**, so announcing
  from inside the module would run the query before the insert and answer **one edit stale**. The caller
  announces after the write resolves.
- **The route stays and the pill still reads it once on mount**, because *"a subscription only reports
  changes after you subscribe; a file nobody has touched in an hour still has a last-changed-by and no
  signal is coming to say so."*

It also draws the scope line explicitly: *"The indicator itself is unchanged. Whether it should exist is a
separate question and a product decision; this is the reversible half."*

**Marked `[cut]`: `879173af6` — existing entry #20 — replaced it about three and a half hours later.** The
route is gone from `server/routes/projects.mjs` (zero on `main`) and nothing in `server/` broadcasts
`signal:source-activity` (zero, with a positive control: `build-runner.mjs` still broadcasts 7 signals).
The constant survives in `shared/signals.ts` as residue.

**The comment left at `src/pills/BuildProgressPill.tsx:35` carries your own words for why**, and they are
worth having in the file since they settle the direction:

> Skip: **"you can just push to the pill like we push to chat"**, **"it's just a different filter on
> events"**.
>
> *This replaced a `/:name/source-activity` route polled every 1000ms per open file, and then a bespoke
> `signal:source-activity` broadcast that was **a second push mechanism beside the one already here**.
> Both are deleted.*

So this commit and the poll it replaced were both superseded by deriving the answer from events the client
already receives.

**One line of residue that should have been cut with it, and survives the strip.** `'signal:source-activity'`
is still declared in `shared/signals.ts:19` with a 300-second expiry — **four occurrences at `387de3255`,
the same four as on `main`, and every other one is a comment describing the mechanism's removal.** Nothing
broadcasts it and nothing subscribes to it. It is one line, and it is the kind of line that makes the next
person think the signal exists. `ef7085929`, `review-routes-mcp`

---

## The guard from #56, deleted

### #60 [cut] …and 25 minutes later it was deleted, because it could not see the file it was written for

**2026-08-17 19:10.** Two independent reasons, either sufficient.

**It was blind.** The guard reassigned `fs.readFileSync` on the namespace object. An ESM named import of a
builtin — `import { readFileSync } from 'fs'` — binds at instantiation and **never sees that**. Measured,
not reasoned:

```
named import : no-throw
namespace    : ERR_TLDA_SYNC_IO_WHILE_SERVING
```

**29 of 35 non-test modules under `server/` import those functions by name, including
`server/routes/projects.mjs`** — so the guard was blind to the exact file it was written for, and **could
not have caught the stall it was written about.** *"A clean run under it proved nothing while reading as
coverage, which is worse than no guard."* Preloading via `node --import` was tested too, same result.

**It was redundant.** `server/lib/lag-profiler.mjs` samples the isolate and walks the stack, so it
attributes any stall to the frames inside it regardless of which API caused it — all blocking, not just
`fs`, every import form, already in production, no flag. **It is what produced the attribution actually
used**: `254.6ms readFileSync @ node:fs | 219.8ms edit-events.mjs:49`.

The commit turns the lesson on its own author: *"Tonight's whole lesson is to ask whether a thing should
exist before making it work, and the answer applies to my own work or it is not a standard."* It then
quotes you — **"most of that didn't need to be moved off the event loop, it needed to be deleted."**

This is the same fact entry **#18** records from the other side; #18 notes the guard was *"deleted 25
minutes later as blind."* `02716242a`, `bhief-of-staff`

---

## Where the disk actually went

### #61 [retained] Loading the project list was reading 130 MB, and 99.998% of one record was a second copy of your files

**2026-08-17 19:50.** This is the repair for what arming the guard in #56 exposed. `GET /api/projects`
reads every project's lifecycle journal in full, synchronously, on every request — **172 journals, 130 MB
measured on the live volume.**

**The commit records being wrong about where the bytes were, before measuring**, which is why the entry is
worth reading: *"I assumed the operation log was the bulk and was about to split the file on that basis."*

```
byRequestId        39 entries    12.2 MB
revisionLifecycle  22 entries    82.1 MB   <- the bulk
```

**3.7 MB per revision.** In the largest single revision record, the `command` field was **54,374,893 of
54,376,465 bytes — 99.998%.**

`command` carries `blobs`: base64 of every changed file, plus both manifests. It exists so a re-send can
fire, **and that path filters on `state === 'pending'`.** So the payload is unreachable the moment the
replica settles, **and it was being kept forever, per revision, per binding.** The commit names it as the
same disease as the duplicate ingester in entry #17: *"a second copy of file bytes the source revision
already holds."*

`recordReplicaResult` now drops `command` once the state leaves pending and keeps everything that is not
the payload — state, daemon key, operation id, result, timestamps. Live at
`server/lib/source-lifecycle.mjs:999`.

**Nothing that is still reachable is deleted**, which is the distinction that matters given the standing
rule that this app does not delete things: a pending replica keeps its command or the retry cannot fire.
The test asserts **both directions** *"because either alone ships a bug"*, and asserts the on-disk size,
*"which is the property that actually mattered."* `18e18c4e5`, `bhief-of-staff`

---

## Diagnostics

### #62 [retained] The server stopped doing 2,500 allocations per traced event to discover it had nothing to do

**2026-08-17 20:11.** `trim()` on the control-plane trace store runs on **every append — 26 call sites in
`unified-server.mjs`**, on the mint, chat, daemon-frame and source-op paths — and it did the full eviction
sweep regardless: a 2,000-element Set rebuilt from every retained event plus a 500-element array of keys,
**per traced event, whether or not anything needed evicting.** Each block now runs only when its own bound
is exceeded; steady state is two length comparisons.

**The store had no tests at all**, so the risk — eviction silently stopping — was uncovered. The new test
asserts the boundary in both directions: at the bound nothing is dropped, one past it the oldest event goes
and its now-empty trace with it.

**A first draft of that test was theatre, and the commit records it as such rather than quietly replacing
it.** It called `recent()`, which returns *traces* rather than events and takes a positional number, and was
handed an object — so it **silently fell back to its default limit** and then asserted a field that trace
objects do not have. **Vacuously true.** It now asserts the snapshot's own retained counts.

**The store was kept rather than deleted, and the reason is stated as a judgement rather than assumed:** it
is in-memory, bounded, duplicates nothing durable, and *"lag-profiler is what attributed the 809ms stall"* —
the same diagnostic that made #60's deletion safe. **The open question is named and left open:** *"Whether
anything reads its two routes is a separate question and a separate, safe deletion."* `b6e9ad313`,
`bhief-of-staff`

*Written by `agent-xkrt`, marks measured by whether the strip's own diff (`merge-base..387de3255`) removes the code.*

### #63 [retained, on a path the design replaces] One machine that stopped answering was making every later save do 54 MB of pointless work

**2026-08-17 20:16.** **One stuck copy of your paper was 54 MB, and it got re-sent on every push you
made — and re-read on every app load — for seventeen hours.** It now gets given up on after six
hours.

The mechanism: when the server accepts a push it records a *replica* per linked machine, carrying the
command — which is base64 of every changed file. If a daemon never answers, that replica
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

### #64 [retained] A table nobody had ever deleted a row from had reached 621 MB of the 9.6 GB database

**2026-08-17 20:25.** **You would not have seen this one.** Nothing was slow because of it yet and
nothing was wrong on screen — it is disk, on the box that ran out of disk. It is here because a table
that only ever grows is the same shape as several things in this report that *did* become visible.

`daemon_outbox_processed` is the at-most-once ledger — a daemon redelivers an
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

### #65 [retained, on a path the design replaces] The sweep in #63 actually reclaimed the 54 MB it was written for

**2026-08-17 20:47.** #63 aged a replica from its own `updatedAt`. Run dry against the live volume it
reported *"pending expired: 0"* and reclaimed nothing from the one replica that mattered — because the
fan-out re-sends a pending replica on every accepted revision and each attempt refreshes `updatedAt`.
**A replica that has never once succeeded therefore looked permanently fresh, and the expiry could
never fire on exactly the replicas it exists for.** The clock is now the revision's `acceptedAt`.

This is 31 minutes after #63 and it is the entry to read if you want to know why this report's numbers
are worth anything: *"the fixture passed with the wrong clock. What caught it was a dry run against
real data, which is the only reason this is not shipped and silently doing nothing."*

Addressed an actual problem — the defect being its own predecessor. `f8719ca7e`, `bhief-of-staff`

### #66 [retained] Seeking in a recorded lecture stopped freezing the app for everyone else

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

### #67 [retained] A lecture whose metadata is broken shows up as broken instead of vanishing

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

### #68 [retained, on a path the design replaces] A file you deleted eleven days ago stopped blocking every edit you made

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
`.bak-before-deletion.tex` did this to one project from **2026-08-07**, and every source push was
refused with `sourceManifest contains nonexistent authored file` for **eleven days** — still refusing
at 04:43 that morning. That is a claim about the log, not something I re-measured.

Addressed an actual problem. `c504ae687`, `bhief-of-staff`

### #69 [retained, on a path the design replaces] Saving a paragraph stopped waiting on a 14 GB copy of your paper's history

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

Measured, per the commit: on one project the copy was **14 GB against a 33 MB source tree**, taken
before the server had decided anything and again in reverse on rollback — and the daemon allows one
in-flight source request per project, so the author's next edit queued behind it. Rejection latencies
on 08-17: **14m 26s, 21m 10s, 53m 47s.** It got worse the more the paper was written, because every
accepted push appends another revision to copy.

Addressed an actual problem. `9b5dcaafe`, `sync-manifest-reconcile`

### #70 [retained, on a path the design replaces] A push the server never answers stops swallowing everything you type after it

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
server is very late rather than silent — every rejected operation on that project eventually did get its
terminal result, up to 53m 47s later — so a short deadline would expire requests that were going to be
answered and put two concurrent pushes in flight against a server already struggling with one.

`createSourceSync` now **throws** if it is constructed without a positive deadline, so this cannot
silently default to nothing.

Addressed an actual problem: the commit measures the wedge holding that project from 03:15 to 04:48 UTC
that morning, and a restart re-arming it within three minutes from the durable outbox.
`c9bfa258e`, `edits-dont-reach-the-file`

### #71 [retained, on a path the design replaces] The app stopped storing a second copy of every file you ever pushed

**2026-08-18 00:23.** `GET /api/projects` reads every project's `operations.json` in full,
synchronously, on the event loop. `withoutFileContent` in `server/lib/source-lifecycle.mjs` strips
`content` and `encoding` from each stored effect's file entries — the bytes are already in `blobs/` —
and `descriptor` is no longer stored at all: it is hashed into `payloadFingerprint`, and the commit
reports a grep across server, shared, cli, daemon and mcp-server finding no reader.

Numbers from the commit, same 20 pushes of a 376 KB file through the real store: journal
**10,073,035 B → 26,164 B**, `JSON.parse` per call **52.16 ms → 1.55 ms**, `listRevisionLifecycles`
**139.76 ms → 1.16 ms**.

Addressed an actual problem. `ee508ca17`, `app-lockup`

### #72 [retained] Loading the app stopped reading the entire history of all 758 saved projects

**2026-08-18 01:00.** `readShadowIndexInfo` in `server/lib/shadow-changelog.mjs` wanted two facts —
how many versions a project has and which is oldest — and read the whole `git log` with subjects to
get them, discarding everything but the length and the first entry. Reading a subject means reading
the commit object, so it cost one object read per commit per project, on every app load, across 758
shadow repos. It now counts with `rev-list HEAD` and reads only the two oldest commits, since only
they can be the answer.

The comment records a trap worth keeping: `git log --reverse -n 2` applies the limit *before* the
reverse and returns the two **newest**, which is why the oldest pair comes off `rev-list`.

Measured in the commit: one large project, 951 commits, **986.8 ms → 28.8 ms**; the full request
**38,289 ms → 7,501 ms** cold. It also reports the warm-cache case getting *worse* — 2,587 ms → 5,241 ms
— and does not hide it.

Addressed an actual problem. `006036217`, `app-lockup`

### #73 [retained, on a path the design replaces] Without this, #71 would have made the app no faster at all

**2026-08-18 01:07.** **#71 stopped the app writing 13 MB of junk into a file it reads on every load.
It did not shrink the 13 MB already there, so loading would have stayed exactly as slow.** This is the
half that reclaimed it — the first push after it landed rewrote the file to 21 KB.

Same author, an hour after #71, correcting his own report of it: *"0a1f70e6d
stopped WRITING inline file bytes and the unread descriptor. It did not remove the ones already
stored, and I reported it as though it had."*

Every caller reads the whole journal, mutates one key and writes the object back, so a record written
before that change carried its bytes forward verbatim on every subsequent write, forever.
`journalStorageShape` now applies the shape to **every** record inside `writeOperationJournal`, so the
first push after this landed rewrote the file lean.

Measured in the commit: a journal built to 15 pushes on `main` — 7,554,935 B — handed one more push by
this code became **21,072 B**. Without it one project’s 12.2 MB across 41 records would never have been
rewritten and `GET /api/projects` would have gone on parsing 13.3 MB, which is what #71 was for.

Addressed an actual problem. `218d50751`, `app-lockup`

### #74 [cut] A refused push said which way your file list and the server's disagreed

**Cut, and you can skip it.** The whole refusal is gone after the strip, not just the wording: the
strings `does not match sourceManifest`, `declared but not in snapshot` and `Bootstrap requires a
complete source snapshot` all return **zero** at `387de3255` and all return hits on `main`, so the
zero is the tree and not the query. The strip deleted the old push route this refusal lived in.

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

### #75 [retained] Reading a conversation stopped taking 39 seconds and returning the oldest messages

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

### #76 [retained, on a path the design replaces] An edit you made just before the daemon restarted gets sent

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

Measured on a live project: he rewrote a passage at 05:36:41Z, the daemon restarted at 05:38:14Z, and at
05:44 the server was still 165 bytes behind across three samples — **flat, not lagging.** Nobody was
going to send it; a person pushed it by hand from his checkout.

Addressed an actual problem, and the commit ran the counterfactual rather than reasoning about it:
without the check the test sends nothing at all, which is the reported loss exactly.
`0ce9b6722`, `edits-dont-reach-the-file`

### #77 [retained, on a path the design replaces] Another 4 MB out of the file the app reads on every load — and this one could only be done after #69

**2026-08-18 01:52.** **Same file, same app-load cost as #71 and #73: 3.95 MB of it was a second copy
of a conflict report already sitting on disk beside it.** What makes this entry worth reading is not
the megabytes — it is that **doing it a day earlier would have destroyed the only copy.**

A refused push's `terminalResult` carried the whole stale-base evidence object —
one classification entry per file in the project, **3.95 MB across 13 records** on one project — in the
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

### #78 [retained] A line in your paper stopped reverting to its old wording under you

**2026-08-18 02:27.** He said it, that day, and the commit quotes him: *"you just dont use a earlier
build even if it ends later."* A line in a live document changed from what he had just asked for back to its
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

**Checked against your 06:3x ruling that three edits in sequence descend rather than race, and are
not invalidated by the first: this entry is consistent with it.** The discard fires only on
`acceptSeq < publishedSeq` strictly. A build descending from the winner carries a *higher*
`acceptSeq` and is never discarded; equal still publishes. Only a competing older base loses, which
is what the ruling permits.

**He asked for it** — his words, same day, quoted in the commit — and it addressed a real defect he had
already paid half an hour for. `5296f6867`, `msgid-reference`

### #79 [retained, on a path the design replaces] A push stopped being able to delete prose the server held and your machine did not

**The disposition needs its qualifier and I would not compress it.** On the new bundle carrier there
is no `expectedRevision` at all — it is deliberately not sent, ancestry answers it — and since
`bb3defb0f` the server rebases before it refuses. **So making a base deliberately stale to force a
three-way merge is a repair to a mechanism the new carrier does not have.** It is also exactly the
repair the *socket* carrier still needs, and that carrier still runs (`daemon/source-sync.mjs:283-284`,
and unconditionally on retries at `:431`). Measured by `agent-tx07` at `fb6ef0a56`. **If the socket
carrier is meant to die, this row is `should have been cut`.**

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

### #80 [retained] The written spec of how sync resolves a conflict stopped describing behaviour removed months earlier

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

### #81 [retained] A version of your paper became a git commit instead of a directory of snapshots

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

**One thing inside this entry I could not classify, stated rather than guessed.** That pre-cutover
compatibility path is still in the post-strip tree — twelve `sha256:` sites and three
`revisionFileHash` sites in `server/lib/source-lifecycle.mjs` at `387de3255`. It exists to carry
revisions accepted before 2026-08-18 03:45. **Whether any project still holds one is a question about
the live volume, not about the tree, and I did not check it** — a `git grep` cannot answer it. If none
does, this is dead weight and the sub-path is `should have been cut`. The entry's mark is `[retained]`
because the git-backed store itself plainly is; the compatibility half is unresolved and someone with
the volume in front of them can close it in a minute.

**This is the commit that wired the store #44 describes as unwired.** `0e17f9ea2` added
`server/lib/source-git-store.mjs` on 08-17 saying it was *"not wired to anything yet"*, and that was
true until 03:45 the next morning. `git log -S'createSourceGitStore' main -- server/lib/source-lifecycle.mjs`
returns exactly one commit, this one; the parent has zero occurrences in that file while still
containing it, so the zero is the world and not the query. Both call sites are on `main` now —
the import at line 7 and `createSourceGitStore({ gitDir })` at line 202.

**Neither** — nobody is quoted asking for this and no defect is named in the message. It is a
foundation the next four entries stand on, and #82 is where a user-visible loss gets fixed by it.
`6001197b4`, `actual-versioning`

### #82 [retained] Your prose gets committed to your own checkout when the server accepts it, not when the paper builds

**2026-08-18 03:58.** The only caller of the mirror was **the tail of a successful build**. So a paper
that did not build was a paper whose author's disk was never committed — the commit says that is how
**three hours of somebody's prose came to exist only in a working directory.**

The trigger moves to the accept. Same sender, same `mirror-shadow-ref`, same daemon receiver, same
`preserveAuthorCommit` compare-and-swap onto their branch — reached from the event that actually means
there is new work to preserve. The commit is explicit that nothing here is a second mirror.

Two things about how it sends:

- `refs/tlda/mirrored` is a **have**, so the bundle is `mirrored..source` rather than the project's
  whole history. The whole history in one base64 RPC body is what **timed out at 53 s on 2026-08-17
  and stopped mirroring that project**. The ref advances only when a daemon took it, so a failed attempt
  bundles from the same basis next time rather than assuming this one landed.
- **Mirroring never rejects a push.** The revision is durable either way, and *"a sleeping machine is
  not a reason to refuse somebody's writing."*

The commit also collapses one hash formula into `shared/git-blob-id.mjs`, because manifests now name
git blobs and the materializer, the watcher's drift check and the replica payload all have to agree —
*"the formula had been written out five times by the end of this, and five copies disagree."* While a
daemon is older than its server the comparison **fails closed**: the blob checks throw and
materialization refuses, which is the safe direction.

Addressed an actual problem. `67a109593`, `actual-versioning`

### #83 [retained] The old build-time mirror is gone, and so is the per-project switch that existed to stop it damaging your history

**2026-08-18 04:11.** With #82 driving mirroring from the accept, the copy in the build's tail is the
old mechanism. 65 lines out of `finalizeBuildVersion`, the mirror phase recordings in
`build-dispatch.mjs`, and the part of the push route that only made sense while the build owned it.
The mirror phase now has one writer.

**`mirrorPaused` goes with it, and this is the part worth reading.** That switch was a lever for
turning sync off for one project. It existed because the build mirror committed the **shadow's**
content, which lags the accepted source and does not converge — while a render was wedged it
re-applied its stale copy on every build. On 2026-08-17 **four mirror commits took the same two
changes out of that project's HEAD**, and disk was untouched, which is why nothing surfaced it: `git log`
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

### #84 [retained] The app stopped telling you your paper failed to compile when it had compiled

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

### #85 [retained] Two pushes close together stopped producing a message saying you had staged something you had not

**2026-08-18 05:43.** `mirrorAcceptedRevision` is kicked off per accepted push and never awaited, so
two mirrors for one project ran concurrently and collided inside `preserveAuthorCommit` **on the
author's real git index**. The later one committed and pointed the index at its own blobs; the earlier
one then found an index matching neither the HEAD it captured nor its own shadow entry, and refused.
`serializeProjectMirror` in `server/routes/projects.mjs` now chains them one at a time per project.

**The refusal read as the author having staged something, and they had not.** By the time anyone
looked the winner had finished and `git diff --cached` was empty — which is what made it invisible from
outside. It produced `cannot preserve <project>@394f283: a staged .tex differs from
shadow` on a live project at 09:24:51Z.

Reproduced with two concurrent `mirrorShadowRef` calls on one checkout: one of the two fails every
run, and which guard catches it depends on interleaving. **The guards are correct and stay** — the
commit's own line is that they must not be handed a race to adjudicate.

Addressed an actual problem. `d89d20bb8`, `actual-versioning`

### #86 [retained] Activity cards stopped showing you what was happening seven minutes ago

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
never again — his pushes on that project, rejected with a conflict the daemon logged ten times. **387 of the
rows behind them were the activity events he was watching.** `daemon_sent_at_ms` is stamped when the
message is built, so the 65 s → 428 s client-side latency was queue residency, not network time.

The commit is explicit about its own scope: this is a backstop, not a retry policy, and *"the cure for
a rejection that never acks belongs on the server side, where the rejection is, and is not in this
commit."*

**He reported it** — his words, that morning — and it addressed a measured defect.
`7390a7ba5`, `msgid-reference`

### #87 [retained] An agent told it has no preamble now gets told the macros could not be read

**2026-08-18 05:49.** An agent working in one of the projects was told *"you have no project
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

### #88 [retained] Work the server refuses now lands in your checkout where you can look at it

**2026-08-18 04:20.** When the server refuses a push as stale, the push was never lost — the
snapshot is committed before staleness is tested, so it was already a real commit. What it had no
way to be was **looked at**: it was reachable from nothing, invisible to the person who wrote it,
and one `git gc` from actually being gone.

It now gets a name at both ends. The server moves `refs/tlda/refused/<project>`
(`markRefused`/`refused` in `server/lib/source-git-store.mjs`), the refused commit rides the same
bundle as the accepted one, and the daemon writes `refs/tlda/refused/HEAD` in your checkout
(`daemon/shadow-mirror.mjs`). So `git diff HEAD refs/tlda/refused/HEAD` exists on your own disk
instead of the work sitting in a rejection payload on a server.

Two details in the diff are the load-bearing ones. The refused commit is a **sibling** of the
accepted one rather than an ancestor, so the ordinary fetch does not reach it and it needs its own
refspec — `git fetch <bundle> +<refused>:refs/tlda/refused/HEAD`. And it is mirrored **on the
refusal** rather than riding the next accept, because a stalemate is a run of refusals with no
accept between them, so waiting for an accept would wait exactly as long as you were stuck.

Addressed an actual problem, and the failure it fixes is one you would experience rather than one
the code merely permits. **It is also incomplete as shipped — see #105**, which is where this
turns out to have run only in the case nobody is ever in.

**`[retained]`, but only three of its four parts.** The mechanism survives the strip and is carried
into the new accept path: `markRefused` and `refused` are in `server/lib/source-git-store.mjs`
post-strip, `refusedRevision` is in `daemon/shadow-mirror.mjs`, and `source-lifecycle.mjs` calls
`markRefused` from **`acceptBundle`** — the new path — as well as from `submit`. **What goes is the
fourth part, the call site in the old push route**, which the strip deletes along with everything
else in `processProjectPushSerialized`. So the feature lives; the place it was wired in changes.
`2e58f9583`, `actual-versioning`

### #89 [retained] Reading a conversation stopped returning a few of its messages and calling it the conversation

**2026-08-18 06:51.** Asking for the conversation between two agents is `A <> B`, which means
`(from:A & to:B) | (from:B & to:A)`. That pair test **ran in JavaScript, after the database had
already cut the results to the page size.** So the store returned the newest N events involving
*one* participant, and the pair test then threw most of them away.

Over anyone busy that leaves nothing. Measured in the commit against the deployed box:

```
thread(agent: app-lockup, page_size: 5)               0 of 4 messages
thread(agent: app-lockup, page_size: 400, since 6h)   all 4
thread(agent: chief,      page_size: 5)               1, of 8 that day
```

Same data, same code, minutes apart — the rows were there and the read dropped them. **A read that
returns a subset with no error is worse than one that fails, because it looks like an answer.**

The pair test now goes into the query: `_queryPairEventsForSearch` in `server/lib/fleet-store.mjs`
runs each direction as its own bounded branch and unions them, so a limit counts rows that
qualify. Only the bare `A <> B` shape takes this path; compound filters still go through the old
post-filter, which stays as the correctness backstop.

Addressed an actual problem, with the before/after measured on live data. `b13ed14c8`,
`fleet-db-blocking`

### #90 [retained] The refused-push feature was inert on delivery for a day, because the wire dropped the field

**2026-08-18 07:07.** #88's server half produced `refusedRevision` and its daemon half consumed it.
**Nothing carried it between them.** `mirrorShadowViaDaemon` in
`server/lib/shadow-mirror-rpc.mjs` rebuilds its params object field by field rather than spreading,
and the new field was not among the fields — so the daemon would never have written
`refs/tlda/refused/HEAD` and #88 would have done nothing in production.

The diff is one parameter and one line in the forwarded object. The size is not the point; the
class is. This is the exact shape `AGENTS.md` describes under *"Prove the wire"* — **a boundary
that reconstructs its payload rather than forwarding it** — and it is the same function and the
same failure that `AGENTS.md` already cites for `refusedRevision`.

**The test did not catch it because it called `mirrorPayload` and `mirrorShadowRef` in one
process: both ends, no wire.** The commit's own message says so, and notes that the literal now
appears in five files rather than four — the occurrence count that would have found this in
seconds.

Addressed an actual problem. Verified live: `refusedRevision` is in
`server/lib/shadow-mirror-rpc.mjs` on `main`.

**`[retained]`** — the mirror still carries the field on the sync branch
(`server/lib/shadow-mirror-rpc.mjs:66` forwards it, `daemon/shadow-mirror.mjs` consumes it and writes
the ref). **`agent-tx07` adds that there is now a second route to the same ref**: `GET /source-bundle`
bundles it with `includeRefused: true` and the proposer fetches it. **Two routes carrying one
pointer** — not a reason to cut this fix, and worth someone deciding whether both are meant.
`ae248d55e`, `actual-versioning`

### #91 [retained] Asking for an agent and giving it a job stopped losing the job every time

**2026-08-18 06:36.** `delegate({mint: …})` sent two durable operations: `spawn`, then `delegate`
once the new agent's id came back. The first waits on the minted agent's **real login** — about 20
seconds for a Claude seat — while the MCP client stops waiting at
`FLEET_DURABLE_SEND_DEADLINE_MS = 15s` and answers `queued`, **and the queued branch returned
without ever sending the second leg.**

15 is less than 20 with no load and no concurrency, so **the task was dropped on every mint, not on
a slow one** — from `42fe1daa2` on 2026-08-08 onward. What the caller got back was *"Mint for X is
still in flight … Not delegating yet"*: a retry loop for something the caller could not fix.

The delegation now rides on the mint. `spawn` carries a `delegate` body, the server attaches the
task to the shell row it reserves **before** it asks the daemon to launch anything, and one
`operation_id` covers both halves so the outbox retries the whole thing. There is no second leg to
abandon, and the ack is no longer gated on login. Failures are symmetrical: a refused delegation
fails the mint and retracts the shell, a launch failure retracts the task, and a spawn carrying a
delegation with no row to attach it to is an error rather than a silent drop.
`server/unified-server.mjs` (+474/−…), `mcp-server/fleet-tools.mjs`.

**Proved across the real wire rather than from both ends of one process:**
`bin/server-originated-claude-mint-real-daemon-test.mjs` runs a real server, a real daemon and a
real MCP stdio client, and asserts the task is attached before the agent logs in — plus that login
really does land past the 15s deadline, so the test cannot quietly stop exercising the bug.

Addressed an actual problem. **Worth noticing on its own:** the commit also records that the
existing real-daemon test's shell assertion had never once run to completion, because every mint
failed above it. `945d7df89`, `mint-attaches-its-task`

### #92 [retained] Searching what agents did got slower every day forever, because nothing ever deleted anything

**Every search over agent activity walked a 1.03 GB index, taking 273–698 ms, and more than half of
what it walked was over a month old.** Nothing had ever removed anything from it, so the cost grew
with the age of the project rather than with what you were looking for. Old tool calls are now
dropped after 30 days; **nothing anyone said is touched.**

**2026-08-18 07:10.** `activity_events_fts` indexes tool-call exhaust — text, tool, description,
command — and **nothing had ever swept it.** On the live database: 1,092,963 activity events,
603,124 of them older than 30 days, in a **1.03 GB** index that every activity search walks at
273–698 ms.

**What is deliberately not pruned is the more interesting half.** Conversation and transcripts stay:
`events_fts` is external content over `events`, so dropping entries there would make search stop
finding messages that are still present — silently, which the commit names as the same defect class
as #89. And `session_entries` cannot be re-indexed after deletion, because the JSONL ingester keeps
a per-file cursor and only forwards new bytes. **Nothing anyone said stops being findable; only old
tool calls do.**

Progress is a monotonic id watermark in `search_index_meta`, and that is correctness rather than
bookkeeping: FTS5 has no delete-if-present, so deleting the same rowid twice raises
`SQLITE_CORRUPT_VTAB` and the index is unusable from then on. Only ids strictly above the mark are
touched, so a retried or overlapping sweep repeats nothing. The mark can step over a row whose id
is in range but whose timestamp is not yet past the cutoff, leaving it indexed for good — the safe
direction to be wrong in, and the commit says so.

**One line worth carrying:** the commit reports that a deliberately broken delete expression, with
one field dropped, **passed every `integrity-check`** — because integrity-check verifies the index's
internal structure, not that it agrees with the content table. Only per-field probes caught it.

Addressed an actual problem. `server/lib/fleet-store.mjs`. **It does not shrink the file** —
`auto_vacuum` is `NONE`, so freed pages go to a freelist that already held 501 MB. `48abaff67`,
`fleet-db-blocking`

### #93 [retained] Nothing you can see — a test, added because the feature two entries up shipped broken

**This changes nothing about the app and is here because the thing it tests was silently dead for a
day.** #88 built a way for a refused push to reach your checkout; #90 found that the connection
between the two halves dropped the field, so it would have done nothing at all. This is the check
that would have caught that, and it works by actually sending the message over a real socket to a
real checkout and then looking at the disk.

**2026-08-18 07:16.** Adds `bin/a-refused-push-reaches-the-checkout.test.mjs` (164 lines) and
changes no production code.

It exists because of #90. #88 and #90 were each checked at their own ends — one proves the accept
path and the bundle format and says plainly that it does not cross the WebSocket hop, the other
proves the params object the sender builds — and **nothing proved the three were joined.** That gap
had a live bug sitting in it for a day.

So this one runs a real spawned `unified-server`, a real `/ws/fleet-daemon` socket, the daemon's own
`mirror-shadow-ref` handler, and a real git checkout. **The assertion is `git rev-parse
refs/tlda/refused/HEAD` on the far side, never the sender's return value** — a proof that reads what
the sender returned is still reading the sending half, and the only thing that counts to a stuck
author is what git says on their own disk. It then asserts the refused commit is a sibling of
`HEAD` rather than `HEAD`, and that `git diff HEAD refs/tlda/refused/HEAD` shows the refused side.

**Written to fail on the pre-fix code and verified by reverting `3cffbbce2` rather than by
assuming:** the frames still arrive, both of them, with `refusedRevision` absent, and the failure
message prints the frames so the next person sees the wire carried the message and not the field.

Addressed an actual problem — the one in #90. It runs 30–70 s, most of it the mirror genuinely doing
bundle and git work. `fe0484686`, `edits-dont-reach-the-file`

### #94 [retained] A supervised bot stopped competing with itself for its own name, 44,575 times

**2026-08-17 03:08.** The bot manager asked for a **fresh agent named after the bot on every
start**. The shell that request creates holds the name — so the next start collided with the shell
the previous start had made. **The launcher competed with its own child for the child's name, and
lost to itself every time.**

Both fallbacks were already dead: the wake fallback resolves a mint by friendly name within the
environment, and nothing has written such a mint since `tlda bot enlist` was removed in `3ba24fd30`,
so `no local mint recorded` was the only answer it had. **On stable that is 44,575 launch attempts
for four bots since 2026-08-15T03:39Z.**

A supervised bot is one durable fleet participant per environment, so its mint id is now derived
from that pair. The specific bug underneath is worth stating: `mint-core` already requests a seat
only when the mint has no fleet id, but **the daemon's bot pre-reservation runs ahead of `mint-core`
and did not make the same check**, so it re-created the agent `mint-core` was about to reuse. Both
sides now use the shared predicate. `bin/fleet-daemon.mjs`, `cli/tlda.mjs`, `daemon/mint-core.mjs`,
`daemon/mint-store.mjs`.

Dropping `--fail-if-not-fresh` and the wake fallback follows: reuse is structural rather than a
fallback, and **refusing a taken name is what turned a collision into an unbounded relaunch.** A
mint that collides gets an alternate name and its bot goes inert, which is the design — and
recording that alternate name had been impossible, because `setFact` treated the assigned name as
conflicting with the requested one, so `mint-core` retried an unrecordable seat forever.

Addressed an actual problem. **Scope stated honestly in the commit and worth repeating:** only the
CLI, daemon predicate and `mint-core` halves are exercised by the test; the daemon's own wire needs
a running daemon on the new code, which is a deploy. `2729fba99`, `bot-launcher-race`

### #95 [retained] A reconstructed history can carry when the work happened, instead of when it was imported

**2026-08-18 07:45.** `acceptRevision` took an author name and an email but no date, so anything
rebuilding a history — a migration, an import — had to set `GIT_AUTHOR_DATE` on `process.env`
around the call and restore it afterwards.

**That window is shared.** Anything else committing concurrently inherits the date, and this store
is called from a request path, so that is not hypothetical. It is now a parameter: `author.date`
sets `GIT_AUTHOR_DATE` and `GIT_COMMITTER_DATE` in the child environment only
(`server/lib/source-git-store.mjs`). The same diff makes name and email conditional rather than
always-set.

What it buys, in the commit's own terms: a commit that does not carry when the work happened sorts
by when it was migrated, so **reading a paper's history by date would give you the migration's order
instead of the paper's.**

**Asked for by another agent, not by Skip** — the commit says `sync-manifest-reconcile` had written
the `process.env` workaround and flagged it as fragile rather than shipping it quietly.
`041c07f09`, `actual-versioning`

### #96 [retained] Supervised bots could not restart at all, and one of the three failures was silent

**2026-08-18 08:31.** `Error: mint bot:testing:todd already has a different launch_recipe` stopped
every supervised bot from restarting. **`todd` had no process at all until this.**

A supervised bot reuses its mint id across restarts — that is what makes it one durable fleet
participant rather than a new agent per start. So every fact describing *this launch* rather than
*this identity* differs from what is stored, and `setFact` treats any difference as a conflict and
throws. **Three facts conflict on a restart, not one**, measured in the commit rather than assumed:
`launch_recipe`, `session_id` and `session_path` all throw `MintFactConflictError`. So fixing the
reported field alone moves the failure one line later.

**The reason the whole class had to go together is the part worth reading.** With only
`launch_recipe` fixed, the session conflict **does not surface**: `recordSession`'s throw is caught
by the `recordProcess(…).catch` in `mint()`, which reports `server-binding-error` and returns the
stored facts — so **the mint returns apparently fine, carrying the id of a session that is dead.** A
failure expressed as a value, indistinguishable from success at the call site.

`updateLaunchRecipe` already existed and was called by nothing; `updateSessionFacts` is new.
`daemon/mint-core.mjs`, `daemon/mint-store.mjs`. This matters beyond the restart because wake reads
the recipe and session back to relaunch, so **a stale recipe resumes a bot into its old
configuration.**

Addressed an actual problem. Verified by reverting the session half alone, which fails on
`session_id`, holding `session-1` while `session-2` is running. `c228e1f84`,
`mint-attaches-its-task`

### #97 [cut] 160 projects were marked as having failed to build while serving their built documents

**2026-08-18 09:20.** The push path ran `dispatchBuild().then(announce).catch(stampError)` — so the
single `.catch` saw **both** the build failing and the announcement failing. The announcement is a
parts broadcast, a project read and a `doc-arrived` event, and **any of them throwing wrote
`buildStatus: 'error'` onto a project whose document was already built and whose page count was
already right.**

**The commit reports 160 projects in that state on 2026-08-18, 157 of them Markdown** — six sampled
at random fetching 200 with 33–37 KB of rendered content while their stored status said the build
had failed. **That number is the commit author's and I did not reproduce it.** It matters that it is
attributed rather than stated: measured against the live server on 2026-08-19 the API reports **3**
projects in `error`, and the two figures are not comparable, because **the API serves a *computed*
status and never exposes the stored field at all** — `server/routes/projects.mjs:186` and `:359`
both spread the stored project and then overwrite `buildStatus` with `durableStatus.status`.

The fix is two-argument `.then`: the rejection handler now sees only the dispatch, and the
announcement gets its own `try`/`catch` that logs and touches no project state.
`server/routes/projects.mjs`. **A status a build earned is not overwritable by a step that did not
do the build.**

Two things the commit is careful about, both visible in the diff. `pages` is deliberately untouched
— `pages: 1` is a true statement about a one-page Markdown document, and deriving it from output
would have erased an accurate field to agree with a wrong one. And the class was checked rather than
the instance: `classroom.mjs:349` has the same shape but its catch attaches directly to the dispatch
with no `then`-body between, so only real build failures reach it.

Addressed an actual problem. **It stops new ones; the 160 keep their stored error until something
rebuilds them, which for a report document is never.** The commit says so and calls repairing them a
separate pass. It also says plainly that it is not covered by a test, and why.

**`[cut]`: this fix lives inside `processProjectPushSerialized`, which the strip deletes** — the
string `announcing it failed` is absent from `server/routes/projects.mjs` post-strip, and
`POST /:name/push` is gone with it. The defect is not carried forward: the new accept path does not
share the `.then(announce).catch(stampError)` shape this was fixing.

**What is left behind is a stored-data question nobody has answered, and it turns out to be a
stranger one than "repair the rows."** Chasing the count above, I looked for who reads the stored
`buildStatus`: **in `server/`, `daemon/` and `bin/` the answer is nobody.** Zero reads, against a
control — the identical query over `cli/`, `mcp-server/` and `src/` returns eleven hits, so the
search works, and **all eleven read it from a route that has already overwritten it.** Meanwhile
nine code paths *write* it: `build-runner`, `build-markdown`, `build-qmd`, `format-builders`,
`classroom.mjs`, `build-worker`, and this push route.

**So a field that several subsystems maintain appears to be read by nothing** — the same shape as
#21 and #98. **If that is right, repairing the rows fixes nothing anyone can see and the real work
is deleting the writes.** I have not established the one thing that would settle it: whether a
stored value reaches a person by some path outside those directories. `0e76a1401`,
`sync-manifest-reconcile`

### #98 [should have been cut] The check written to stop features shipping dead is itself dead in the tree

**Three times, a feature here has shipped where one side sent something, the other side read it, and
nothing in between carried it — so it did nothing, and every test passed.** This commit's message is
about the tool built to catch that, and says of it, emphasised, *"So this runs."* **It does not run.
It is 326 lines that nothing invokes.** What the commit actually contains is nine unrelated lines.

**2026-08-18 08:00.** **Read the diff for this one, because the message and the change are about
different things.**

**What actually landed on `main` here is nine lines** in `daemon/local-artifacts.mjs`: `rechat` no
longer takes a `server_url` parameter. Its only sender, `server/routes/fleet.mjs`, had never passed
one, so `server_url || getServerUrl()` always took the fallback — the parameter existed to be
ignored. Which server a daemon talks to is the daemon's own configuration, not something the server
tells it, so the parameter is deleted rather than sent. That is a real if small correction, and the
commit calls it "FIRST FINDING FIXED HERE".

**The other nine-tenths of the commit message describes a guard that is not in this commit.** It
describes `bin/wire-boundary-guard.mjs` — two rules, an allowlist, four ways the tool lied while it
was being written — and `bin/branch-landed.mjs`, and says of the guard, in its own emphasis, **"So
this runs."**

Both files are on `main`, added by `01c2752f0` — a **separate commit with the identical subject,
author and timestamp**, carrying the two `bin/` files and nothing else. So the original commit's
three files reached `main` as **two commits sharing one subject and one message**: this one with the
nine production lines, `01c2752f0` with the 471 lines of guard. Between them they add up to the
original; neither on its own matches what the message describes. (They are not byte-identical to each
other, which is why they are not one of the duplicate pairs removed from this report's commit list.)

**And the guard does not run.** Every mention of `wire-boundary-guard` anywhere on `main` is a single
`console.log('wire-boundary-guard')` **inside the file itself**. It is not in `npm run lint`, not in
`lint:guards`, not in the release workflow, not called by anything. I checked with a positive
control: the same query for `websocket-boundary-guard`, which is wired, returns its `package.json`
entries in both lint scripts.

**So the guard built to catch the class that has now shipped three times — `agent-route`,
`adopt-shadow-history`, `refusedRevision` — is 326 lines sitting in the tree that nothing invokes.**
This is the same shape as #19 in this file, and the commit's own sentence about it is the sharpest
statement of the problem: a rule that specific, that recently paid for, in the file everyone loads,
did not stop the third.

Addressed an actual problem, twice over — and **the fix for the larger of the two is currently
inert.**

**`[should have been cut]`, and the strip does not reach it.** `bin/wire-boundary-guard.mjs` is not
among the 81 files the strip changes, so its post-strip state is its `main` state: **326 lines,
present, invoked by nothing.** The nine-line `rechat` correction is real and retained; **the mark is
about the guard.** It is not old-sync machinery, so nothing in the current deletion would remove
it — it needs someone to either wire it into `npm run lint`, which is what its own commit says it is
for, or delete it. **Leaving it is the one option that keeps costing**, because it reads as coverage
for a failure class that has already shipped three times.
`74caf2378`, `edits-dont-reach-the-file`

### #99 [retained] A message the daemon can never send stopped doing it in silence

**2026-08-18 09:22.** Two changes about one defect.

**The silence is the defect.** `handleAck` refuses the server's ack for a `source-change` whose edit
operations have not settled — that gate exists so an unanswered push does not vanish while its edits
are unresolved. But it **discarded the ack without clearing inflight, without marking the row and
without saying anything**, so a row that can never leave produced no signal on either side: the
server counting a delivered, acked envelope while the daemon holds it forever. On 2026-08-18 the
only trace was a frozen `min(created_at)`, reconstructed twenty-five minutes later. It now logs at
`warn`, naming the row, the type and the attempt count. `daemon/delivery-runtime.mjs`.

The other half is that the gate was **declared inline inside the daemon's runtime construction**, so
nothing could exercise it — the reproduction had to re-implement it and then prove its own copy. It
moves to `daemon/source-change-ack-gate.mjs` with no behaviour change, and the test now drives the
daemon's gate. What stays stubbed is the store the gate consults, which the commit names as the
honest boundary.

**The gate's own comment records the case that costs a night:** a payload carrying edit operations
with no recorded disposition answers *not yet* — and if nothing ever writes a disposition, *not yet*
is permanent. A stale-base rejection carrying no `authority.currentRevision` produces no retry, so
no disposition, so the row is acked and refused forever. **That is the condition #101 and #103 are
both about.**

Addressed an actual problem. The commit says its reproduction pins the broken behaviour deliberately
so that going red reads as the fix landing.

**`[retained]`, and establishing that turned up something worth its own line.** I could not tell from
the tree whether the `source-change` envelope this gate governs is still how edits reach the server,
or old machinery the strip left behind — the new design pushes a bundle over HTTP instead. **`agent-tx07`
holds the conformance list and answered, and I verified it:**

```
daemon/source-sync.mjs:284   if (!retried && proposeOverHttp(payload)) return true
daemon/source-sync.mjs:431   sendSourceChange(retry.payload, retry.retried)
```

**So the socket carrier runs whenever the HTTP proposal is unavailable, and unconditionally on every
retry.** It is not vestigial; **it is the fallback and the only retry path**, so this gate still
governs live traffic.

**The finding underneath that is `tx07`'s: the design (§5.1) names one carrier for the daemon and says
"nothing else", and the branch has two.** It is row 5.10 on their list — *two answers to one question,
at the carrier layer.* `9a6ec4e67`, `actual-versioning`

### #100 [retained] A push the server had already taken stopped being reported as failed

**2026-08-18 09:59.** `submit()` moved the git ref, then wrote `authority.json`, then returned — so
**a write failure between the two reported a failure for a push the project had already accepted.**
The ref was the head, `readAuthority` believes the ref, and the pusher was handed an error.

That is terminal rather than untidy, and the diff's comment says why: the daemon's next push uses
the revision it was **told** about, which is now behind the head, so **every push after it is
stale-base — with one writer, no collaborator, and nothing that will ever move it forward.** It is
the state a full disk produced on 2026-08-18: `refs/tlda/source` ahead of `authority.json`, four
refusals, no recovery.

New `recordAcceptedAuthority(authority, { refIsBelieved })` in `server/lib/source-lifecycle.mjs`.
The accept stands and the failure is logged instead of returned: losing an `acceptSeq` increment is
recoverable, losing the accept is not.

**But only where the ref is believed, and the existing crash test caught the author getting that
wrong.** `state()` consults the ref only once the stored state says `current`, so on a bootstrap the
ref is ignored — and swallowing the failure there would report an accept the store then refuses to
acknowledge, which is a worse inconsistency than the one being fixed. Bootstrap still fails the push,
and the call site says so in a comment.

**Not a reordering, and the commit is explicit that there is no right order:** JSON-first would have
the file claim a revision the ref does not hold, the same defect the other way round. The argument is
for one record rather than a better order between two.

Addressed an actual problem. The commit notes the ordering it is fixing was the same author's, from
that morning, with a comment calling a crash between the two "recoverable" — recoverable for the
server and terminal for the daemon.

**`[retained]`, and it outlived the path it was written for.** `recordAcceptedAuthority` is at
`server/lib/source-lifecycle.mjs:252` post-strip with four call sites, **including the new
`acceptBundle`.** Its signature changed on the way — it takes a previous head rather than the
`{ refIsBelieved }` flag this commit gave it — so the shape moved, but the guarantee it exists to
make is still being made on the path that replaces the old one. `e1f368753`, `actual-versioning`

### #101 [retained] A refused push stopped being re-sent forever, ~105 times each

**2026-08-18 10:06.** **A refusal is an answer.** It was not treated as one: only success settled a
row, so a refused source-change was re-offered on every inflight deadline, re-sent, refused again,
and never removed.

Measured on one project at 13:39:25Z — **35 pending rows, the oldest from 09:36:54Z, ~105 attempts
each, and `last_error: null` on all of them**, because nothing had ever recorded that the server
replied at all. That is why the deadline warning said *"the server received it and never answered"*
while **the server had answered about 3,500 times.**

New `settleRefused(outboxId, reason)` in `daemon/delivery-runtime.mjs`, called from
`bin/fleet-daemon.mjs` when a `source-change-result` comes back with `ok: false`.

**Keyed on `deliveryId`, not `requestId`, and that clause is load-bearing.**
`handleSourceChangeResult` returns early for a `requestId` with no pending entry, and `pending` is
cleared wholesale on every reconnect — so a settle keyed on the request would be inert on exactly
the long-lived rows it exists for, **which is indistinguishable from a settle that is not needed.**
The server's replay branch makes it worse by answering with the *stored* operation's `requestId`
rather than the live one.

**And the wire did not carry it.** `deliveryId` is the outbox row's own identity, already read by
the server on the way in, and echoed back on **neither** reply. Both now carry it —
`server/unified-server.mjs`, the replay branch and the normal reply. Producer, wire, consumer, all
three; I verified all three are on `main` (`settleRefused` at `daemon/delivery-runtime.mjs:137`, the
call at `bin/fleet-daemon.mjs:1704`, `deliveryId` on both replies).

**Deliberately not gated by #99's ack gate**, and the diff argues it: this path runs only when the
server *has* answered, and only after the sync layer has acted on that answer — the retry is
enqueued, or the project is blocked with its payload held, or the conflict is with a person. What
leaves is a finished delivery, not an unresolved edit. Nothing is dead-lettered and nothing is
dropped.

Addressed an actual problem. **The commit also corrects its own author's earlier estimate to Skip**,
in the message: they had told chief a pinned row costs one slot of a hundred, so seven cost 7% of
throughput. A row leaves the window on ack, not on send — so that only holds while acks are
arriving. **Measured, 112 rows were pinned against a window of 100 and throughput was exactly
zero.** This fix clears the gated rows; #103 is what ends the outage.

**`[retained]`, for the same reason as #99** — the `source-change` envelope this settles is still the
fallback carrier and the only retry path on the sync branch, so a refusal that never settles would
still pin a row there. `2e858a233`, `msgid-reference`

### #102 [retained] Scrolling back through a busy channel's history took between two and eight seconds

**Opening the history for a label like `fleet` took 8.1 seconds, `bot` 5.6, `ops` 2.4** — and most
of that work was spent looking up who received messages that were never going to be shown to you.
It now looks them up only for the page you get: 8.1 seconds becomes 6.1. **Still slow, and the
commit says so plainly** — this is not the fix for the multi-minute stalls and should not be read
as one.

**2026-08-18 09:03.** `queryChatHistoryBlocks` selected the full row list in every branch of its
union, and that list carries a correlated `to_json` subquery — **a probe into a 2.58 M-row
recipients table for each candidate row, including all the ones the outer `LIMIT` was about to
discard.**

Counted on the live database at limit 100, by registering a SQL function in place of that subquery
so evaluations could be counted directly:

```
label        candidate rows   to_json probes, before -> after
ops                   4,236          4,236 -> 100     42x
bot                   5,905          5,905 -> 100     59x
fleet                 9,868          9,868 -> 100     99x
dot-claude           12,281         12,281 -> 100    123x
```

The page is now picked on `(id, timestamp)` and the winners hydrated once.
`server/lib/fleet-store.mjs`. Candidate row counts are unchanged — same branches, same rows
considered; only the hydration moves.

**The commit is unusually careful about what it is not**, and that is worth carrying: *"This is NOT
the fix for the multi-minute stalls, and should not be read as one."* Measured warm it is worth
7–27% — `fleet` 8,113 ms → 6,110 ms, `ops` 2,400 ms → 2,229 ms. Cold it should be worth more, and
**by how much is unmeasured**, because a cold run needs a page cache nobody should drop on the
serving box. The warm number is stated as a floor, not an estimate.

It also names two things it does not do: the branches do not become covering-index scans, and it does
nothing about the compound-`SELECT` ceiling — three branches per block against
`SQLITE_MAX_COMPOUND_SELECT` of 500 **still fails above ~166 blocks, which several real labels
exceed.**

Addressed an actual problem. Verified against the previous form on four real labels at limits 10 and
100: byte-identical id, timestamp and recipient lists on all eight. `13b8386d8`, `fleet-db-blocking`

### #103 [retained] 36,000 messages had been stuck behind seven since 15 August, and the queue reported them as accepted

**2026-08-18 10:12.** This is the outage the two entries above circle. **FIFO held across the whole
durable queue, so anything the head could not send stopped everything behind it, regardless of
type.**

Measured on the testing daemon: seven `source-change` envelopes created 09:36–09:41 on **15
August**, re-sent across **113 reconnects**, acks refused every time by the gate — a source-change
carrying edit operations with no recorded disposition can never be acked, which is exactly the
permanent *not yet* #99's comment describes. Those seven plus the rows sent alongside them filled
the in-memory inflight set to **112 against a batch window of 100**:

```
the 100 rows pending(100) returns:
  already attempted, skipped:  100
  actually sendable:             0
```

**The flush sent nothing at all.** 36,000 envelopes had been stranded since 15 August — 6,312
`agent-route`, 3,027 `agent-context`, 575 `rpc-reply`, 2,443 `jsonl-index` — **and every one was
recorded as `daemonQueued`.** A mailbox is not proof of reachability; this was six thousand
undelivered routes reporting as accepted.

**Note the shape, because it is why three days passed.** Below 100 pinned rows this is a percentage
cost. At 100 it is a full stop. **The code reads identically either side of that line**, so only
counting distinguishes them — and the commit says a reading of the source honestly concluded "7%
slower".

The fix stops pretending ordering exists where it does not: a source-change may not overtake an
earlier source-change, and has no ordering relationship with an `agent-route` at all. Rows awaiting
an ack block their own stream and nothing else; the fetch asks for the budget **plus** whatever is
pinned so they cannot consume the window; and once a stream is known blocked, one further query asks
for the rows it is not holding up — which needed the new `pendingExcludingTypes`, because excluding
after the fetch is too late, the window is already spent. `daemon/delivery-runtime.mjs`,
`daemon/outbox.mjs`.

Addressed an actual problem. **Nothing is dropped, dead-lettered or reordered within a stream** —
the seven stuck envelopes stay stuck, in order, and remain somebody's document edits.

**One separate defect it reports and does not fix:** `pendingOrder` is `created_at ASC, id ASC` with
millisecond `created_at` and a random UUID id, so **envelopes enqueued in the same millisecond are
ordered at random — and 38.8% of live rows share a timestamp with another row.** `356d5440f`,
`fleet-db-blocking`

### #104 [retained] The two log files that had grown to 1.3 GB on your machine now rotate

**2026-08-18 10:41.** `client.log` had reached **955 MB** and `fleet-daemon.testing.log` **342 MB**
on the machine you work on, on a volume that hit 100% with 179 MiB free that day. **Nothing had ever
rotated either.**

**Rotation, never truncation, and that is the design decision rather than a detail.** `client.log`
is the instrument several of that night's findings were measured from — your tab going deaf 295
times among them — so a mechanism that resets the file on a size threshold would destroy the
evidence of whatever made it large. The tests enforce it directly: **replacing the rename with a
truncate turns six of seven red.**

**The two logs need different mechanisms, and using one for both would be worse than doing nothing
to the second.** `client.log` is written by this process, by path, so it gets a size-checked
appender (`server/lib/client-log-sink.mjs`, new `shared/rotating-log.mjs`); the check is
time-throttled rather than per-append because that path takes bursts of hundreds of lines and a
`stat` per line is a syscall per log line on a request path.

`fleet-daemon.<env>.log` is written through a descriptor **launchd owns** via `StandardOutPath`.
Renaming it under the running daemon does **not** redirect the writer — it keeps filling the renamed
inode while the rotated-to path stays empty. **That reads as successful rotation and leaves the
current log blank, which is strictly worse than not rotating, because the log everyone greps is then
the empty one.** There is a test pinning exactly this so nobody replaces it with the simpler wrong
thing. So that one rotates at `tlda daemon restart` (`cli/tlda.mjs`), immediately before the
kickstart, which is where launchd reopens the path — and the daemon restarts on every deploy,
seventeen times that day, so it fires often enough without anything scheduling it.

Addressed an actual problem. Sizes, generation count and check interval are env-tunable
(`TLDA_LOG_MAX_BYTES`, `TLDA_LOG_KEEP`, `TLDA_LOG_SIZE_CHECK_MS`). **Not a disk fix and the commit
says so**: the volume needs 400 GB found, not 1.3. `02583914c`, `fleet-db-blocking`

### #105 [cut] The refused-push ref was only written in the case nobody is ever in

**2026-08-18 11:05.** #88 put the refused commit in your checkout. **The surfacing sat in the `else`
of the conflict branch, so it ran only for a stale-base refusal that produced no conflict markers**
— and a refusal *with* markers is the ordinary case, the one a person is actually stuck in, and the
one the feature exists for.

Measured on a real paper on 2026-08-18: `refs/tlda/refused` carried **an old refused push and none
of the sixteen stranded lines**, because every refusal that stranded them had markers and took the
other branch.

**Populated-but-stale is worse than absent: it looks current, and someone reading it resolves the
wrong merge.**

The diff splits the `else if` into a second `if` and makes only the ref surfacing unconditional; the
conflict record and the no-marker refusal record keep their existing scopes, since a refusal with
markers is already recorded as a conflict. `server/routes/projects.mjs`.

Addressed an actual problem — **and the problem was in the feature three entries of this batch are
about.** The commit quotes the message that shipped #88 — *"mirroring on the refusal is what makes a
stuck author's work visible while they are stuck"* — and observes that the implementation did the
opposite in exactly that case.

**`[cut]` — and I had the reasoning wrong the first time, so here is the checked version.** I marked
it cut on the grounds that the new design has no merge and no conflict markers. **That is false.**
`agent-tx07` corrected it and I verified: the new design merges and **writes conflict markers into
your working copy** — on the *daemon*, at `daemon/source-proposal.mjs:386`, *"A conflict is written
down WITH ITS MARKERS"*, after which the settle loop holds and `daemon/source-push.mjs:128` returns
`conflicted` instead of proposing. So marker-carrying refusals very much still exist.

**It is cut for a narrower and better reason: the conditional this fixed is structurally gone.** The
bug was that ref surfacing sat in the `else` of the conflict branch. In the new accept path the
refused ref is named **unconditionally** inside `if (!result.ok)`
(`server/lib/source-lifecycle.mjs:976`), so there is no branch for it to be on the wrong side of.
**The protection this edit bought is now a property of the shape rather than a patch to it.**

**One related gap, which is `tx07`'s and not mine, and I am passing it on rather than absorbing it:**
the server's 409 carries `status`, `currentRevision` and `refusedRevision` only — **no merged text** —
which is on their conformance list as row 10.14 against §10.3. `7c8239bb1`, `actual-versioning`

### #106 [retained] The accept path was rebuilt to refuse instead of rebase — you have since called it garbage

**Saving a file from your machine goes through this on the stripped tree.** What changes for you is
what happens when someone else has edited in between: **the server stops trying to rebase your work
onto theirs and simply refuses it, and you rebase and send again.**

**You read this on 2026-08-19 at 05:12 EDT and rejected it**, before I wrote this entry:

> **05:12:10** — *"what I'm seeing here, this new scheme where nothing has ever merged on the fucking
> server, is fundamentally, like, incompatible with our build system. And, basically, you can just
> get, like, rejected and rejected and rejected because other people are editing code. Like, you
> can't have a priority queue that works this way."*
>
> **05:13:57** — *"This whole thing is fucking garbage."*

**And it is a regression rather than a missing half.** The older JSON carrier, on a stale base,
derives the three-way and accepts it as `accepted-clean-rebase`. **Same server, same file — the old
carrier rebases and the one this commit wrote does not.** The author's own answer, relayed the same
morning: *"Nobody asked me for fast-forward-only. I read §7.8 as the decision and never implemented
1492"* — 1492 being the line of the design doc that quotes you: *"Rebase when it is mechanical;
refuse when it is a judgement."*

**And it has been fixed since you said so.** `bb3defb0f`, 2026-08-19 05:53 EDT, `actual-versioning`
— *"The server rebases; it refuses only when a person has to decide"* — forty minutes after you
called it garbage. On `accept-path-daemon-push` the refusal branch now carries that as a comment
citing you, and the rebase machinery is in `server/lib/source-lifecycle.mjs`.

**So the entry below describes the mechanism as it was built and shipped, and the fast-forward-only
rule in it is the part you rejected and is now gone.** Recording it rather than quietly updating it,
because what landed in the four days is what this file is for.

**2026-08-18 08:23.** A checkout proposes a commit as a git bundle; the server ingests it into a
quarantine ref and **accepts it iff it descends from what the project already holds.**
Non-fast-forward is the refusal and goes back to the proposer to rebase. New
`POST /:name/source-bundle` (`server/routes/projects.mjs`), `acceptBundle` in
`server/lib/source-lifecycle.mjs`, `ingestBundle` and `fastForward` in
`server/lib/source-git-store.mjs`.

**What it removes is the point.** There is no expected-revision handshake, no declared manifest, no
three-way merge and no retry state machine. **The tree that arrives is the manifest** — so a path
that left the paper is absent because nobody named it, rather than because somebody remembered to
list it. The commit's own line: *"Git already knows how to answer that question and every bug we
shipped on this path was our own answer to it."*

Receiving and accepting stop being the same act: a bundle lands in `refs/tlda/proposed/<project>`
before anything judges it, so a refusal costs nothing and leaves the candidate named and readable
instead of existing only as a rejection payload. The body is raw bundle bytes rather than base64 in
JSON — **a 33 MB file becoming 44 MB of body is what took a box down, and a third of that inflation
was encoding.**

**Nothing calls it, and the commit says so in capitals**, declaring itself deploy 1 of 3: the half
that tolerates the new shape ships first, the half that uses it second, the old path deleted third.
It also writes down the condition under which that stops being a plan — *"If this is still unused in
a week that is a bug, not a parallel accept path."*

**Checked rather than taken on trust: it is still unused.** Every mention of `source-bundle` on
`main` is the route itself and its own test, `bin/a-checkout-proposes-a-commit-test.mjs`. No daemon
or client caller exists anywhere in the tree, and no commit has touched the literal since this one.

**Neither bucket — nobody asked for it and no defect is named**, though the commit argues a class of
past defects motivates it.

**`[retained]`, and the deadline it set itself was met — which I only found by measuring the
post-strip tree, and it reverses what this entry would otherwise say.** On `main` this is still an
endpoint with no caller, one third of a plan. On `old-sync-deletion-land` it is **the accept path**:
`acceptBundle` at `server/lib/source-lifecycle.mjs:880`, the route at
`server/routes/projects.mjs:2168`, and the old `POST /:name/push` and `PUT /:name/source/:file`
**both deleted.** So deploys 2 and 3 exist on the strip branch. **Read against `main` alone this
looks like abandoned scaffolding; read post-strip it is the thing that replaces the old path.** That
is the difference the new mark is for.

**Who calls it post-strip, stated precisely because it is easy to get wrong:** the caller is
**`daemon/source-push.mjs`**, at two sites — a checkout proposing its commit, which is exactly the
deploy-2 the commit described. Plus four tests.

**The browser does not call it and cannot.** `src/panels/TocTab.tsx` and
`src/shapes/FleetPillShape.tsx` mention `/source-bundle` only in a **comment**, and the comment says
why they do not use it: *"A browser has no repository and no git objects, so it cannot propose a
bundle; it hands over the bytes and the server writes the blob. Same accept, same fast-forward rule
against `expectedRevision`, same post-accept effects — only the carrier differs."* They call
`/source-snapshot` instead. **So there are two carriers into one accept**, which is a more
interesting fact than a second accept path would be, and the reason the browser needs one is that
git is not available to it. `cfc1cdb43`, `actual-versioning`

### #107 [cut] A one-line admission that the new path accepted your work without preserving it yet

**Nothing you could see, and that is the point of it** — it is a sign hung on the half-built path in
#106 saying *this takes your push and does not yet build it, mirror it, or tell the other machines*.
It mattered because the alternative to hanging the sign was wiring it up early and losing work
silently.

**2026-08-18 08:32.** #106's endpoint accepts a commit and **does nothing else.** The old push route
also mirrors into the author's checkout, dispatches a build, and fans the revision out to other
bound checkouts — none of which runs there.

Eleven lines: a comment, and `postAcceptEffects: 'none-yet'` on the response
(`server/routes/projects.mjs`), so the gap is visible from outside rather than only in a comment.

The reasoning is the useful part: **wiring the daemon to it before those effects exist would produce
a system that accepts everything and preserves nothing** — a green path with the work silently not
happening, *"the exact failure shape this replacement is being built to remove, reintroduced by its
own first deploy."*

**Still `'none-yet'` on `main`, and the field has no consumer** — one occurrence, the field itself.

Neither bucket, same as #106, of which this is a rider.

**`[cut]`, and it is the good ending rather than a loss.** `none-yet` is absent from
`server/routes/projects.mjs` post-strip. The field survives, but it now **names what actually ran**
— an array rather than a placeholder string — because the post-accept effects this entry was
announcing the absence of now exist. The post-strip comment makes the distinction the field is for:
*"`postAcceptEffects` names what RAN, not what was requested … the accept worked and the work was
preserved are different facts and a caller cannot see the second."*

**So this entry describes a placeholder that did its job and was replaced.** It was a marker saying
*this is not finished yet*, it stayed honest while that was true, and it is gone because it stopped
being true. `6f6a18117`, `actual-versioning`

### #108 [retained] A machine says who its agents are once, instead of 36,000 times a day

**2026-08-18 17:56.** The commit quotes you, and **I checked it against the record: it holds, in
context.** You said it to `chief-night` on 2026-08-18, reading the message volume yourself:

> **17:39:46** — *"seems like we have a junk messages issue more than anything. thats a protocol fix
> not a batching one"*
> **17:40:05–17:40:26** — *"that needs to happen like / 200 times a day / once per mint / how often
> does it happen now"*
> **17:42:17** — *"well ok. 1 thats unnecessary and 2 thats entirely unproblematic"*
> **17:42:25–17:42:40** — *"change the type / demon route says / here i am and these ate my agents /
> 1 message"*

**And you endorsed it five minutes later** — 17:47:22, *"i mean im pretty sure the here i am message
is a good idea fwiw"* — which is the part a quotation of the design sentence alone would lose. **So
this is a citation and not a claim:** the words are yours, you were looking at the volume when you
said them, and you did not take it back.

The answer it measured, on the live testing daemon between 16:00:05Z and 21:40:55Z: **8,532 distinct
`agent-route` messages, about 36,000 a day, against the ~200 a day of real mints.** Both call sites
republished the **entire** roster — every roster change, and every connect and reconnect — so one
agent appearing republished every agent. **355 routes went out in a 375 ms burst after one restart.**

**The decomposition was the error rather than the volume, and that is the finding.** A daemon knows
its agent set as one fact, and splitting it into N messages destroys the *"and nobody else"* half of
it: `setAgentDaemonRoute` can only add, and `removeAgent()` is the only caller of the route delete in
the whole server — so **a route for an agent that died or moved had nothing that could remove it.**
This is the first message that can correct the server's picture rather than only append to it.

So: one `daemon-roster` on daemon start, carrying the daemon key and the agent **id** set — ids, not
names, because a name is a pointer and this is addressing. The server **replaces** its picture for
that key rather than merging, since a merge would leave exactly the stale entries the old scheme
could not remove. `bin/fleet-daemon.mjs`, `server/unified-server.mjs`, `server/lib/fleet-store.mjs`
(`replaceAgentDaemonRoutes`), `daemon/delivery-policy.mjs`.

**The delete is scoped to `daemon_key`, and that scoping is what stops the cure being worse than the
disease.** An agent that *moved* already carries the new daemon's key on its row, so a roster from
the daemon it left must not delete it. **A missing route is a husk — an agent that exists, cannot be
woken, and accepts mail it can never read.**

Not sent on reconnect: a reconnect is not a restart and the agent set has not changed. Per-mint route
publication is untouched.

**He asked for it** (quoted above, unverified by me). **The wire was checked on both ends rather than
assumed**, and the commit names the specific way it would have failed silently:
`replaceAgentDaemonRoutes` is added to `FLEET_STORE_METHODS`, without which the server's store proxy
would not have the method at all. `3f69ce005`, `pm-mint-comms`

### #109 [retained] Liveness pings stopped taking delivery slots ahead of your cards

**2026-08-18 18:42.** The commit quotes you twice and **both check out against the record**, said to
`chief-night` on 2026-08-18:

> **17:49:44** — *"we dont drop activity dude"*
> **17:50:13** — *"nothing rhay communicates an event that is used for anything but transient
> display pn the server can ve disposable"*
> **17:50:33** — *"a heartbeat is not activity"*
> **18:29:24–18:29:34** — *"its data loss / mostly ifnorable but if its the wrong event not good"*

**The sentence at 17:50:13 is the actual rule and the commit does not quote it** — *transient
display on the server* is the test that decides which messages may be dropped, and it is a sharper
statement than either line that was quoted. **You also authorised the wipe this entry describes**, at
18:24:43: *"i grant you the one tome permission to wipe all status updates if thats whats clogging
things"* — one time, which is why it is a wipe in the record and not a mechanism.

So activity stays durable and **only the heartbeat moves.** `activity-health` is a periodic liveness
claim, and the server assigns it to a single overwritten field, `metadata.activityHealth` — so every
one but the newest per agent is superseded before anything reads it. **Each was still persisted to
SQLite, offered, acked and retried until it landed, holding a delivery slot ahead of the activity
events that are your cards.**

Measured 2026-08-18: **4,940 queued heartbeats carrying 18 agents' state, produced at ~70/min — back
to 119 within 90 seconds of wiping 5,339 of them.** The backlog was never the problem; the production
rate is. Wiping bought an hour.

`daemon/delivery-policy.mjs`. Latest-wins keys on `${type}:${agent_id}`, so a newer heartbeat
supersedes **that agent's** queued one rather than evicting another agent's — 18 agents collapsing to
whichever reported last would be a worse lie than the queue was. A dropped message goes through
`warnDropped` and increments `daemonDropped`, so it is counted rather than silent.

**One type moves and nothing else:** `agent-context` and `jsonl-index` were never classified and stay
durable, because `jsonl-index` feeds search and guessing at it is how an index quietly stops being
written.

**He asked for it** (quoted above, unverified by me). **The commit records why it took three attempts
to classify, and it is a naming problem:** `activity-health` and `activity-event` share a prefix and
nothing else, so *"don't drop activity"* and *"drop the health beats"* read as contradictory. It adds
an entry to `docs/naming-errata.md` saying so. `89e18f431`, `pm-mint-comms`

### #110 [retained] The daemon stopped reading a 10.9 MB message it was not going to send

**2026-08-18 19:23.** **Delivery was not dead, it had a ceiling.** Measured by tracking which row
ids disappear over 60 s: **84 delivered/min against 104 produced.** The queue grew because the
ceiling sat 20/min below production — not because nothing was being acknowledged.

84/min is 1.4 messages a second, which is what a 0.3–0.7 s synchronous flush predicts. `flushDurable`
read its window **with payloads** and decided afterwards which rows to skip — so every row already in
flight, or held behind a blocked ordering stream, was still fetched from SQLite and `JSON.parse`'d
before being dropped. **Once the window was in flight that was the entire cost of the tick, and none
of it sent anything.**

Measured on the live testing outbox: **one 100-row window was 11.0 MB, 10.9 MB of it a single
payload, at 271–702 ms per read-and-parse.** The daemon is a relay as well as a queue, and **a relay
that blocks for 0.3–0.7 s at a time cannot read the acks that would retire the rows making it
block.**

The fix is the ordinary claim step of a leased queue: claim the window without the bodies
(`pendingRefs`, `pendingRefsExcludingTypes`, `getWithSize` in `daemon/outbox.mjs`), read the payload
only for a row about to be sent, and bound the batch by **bytes** rather than row count
(`daemon/delivery-runtime.mjs`, `flushByteBudget`). **Bought rather than invented** — the commit
names SQS, Sidekiq, pg-boss and graphile-worker, and explains why none drops in: every off-the-shelf
durable queue is Postgres-backed, and adopting one would mean a database server on every agent box to
relay messages on that box.

The byte budget is 1 MB and derived: at the measured 24.6–63.8 ms/MB the worst case is ~64 ms per
flush. **It is consulted between rows and never before the first, so a message larger than the whole
budget is still delivered, alone, on its own tick** — the commit's line is that a budget which could
starve a large message *"would be data loss wearing the costume of a fix."* Configurable as
`daemon.yaml outboxFlushByteBudget`.

Addressed an actual problem. **Both claim queries are covered, not just the first** — #103's
blocked-stream re-ask had to stop reading payloads for the same reason, or the stall it fixes is
replaced by the cost it was fixing. **Nothing is dropped and durability is unchanged.** It bounds the
per-tick cost, not how much can be queued. `c8103d849`, `pm-mint-comms`

### #111 [retained] Asking for a conversation stopped silently answering a different question

**2026-08-18 15:53.** The commit quotes you and **all three check out**, said to `bhief-of-staff` on
2026-08-18 — and the context is that **you had just hit the bug yourself**, which the commit does not
mention:

> **15:08:46** — *"fucking search bug"*
> **15:08:55** — *"to:me is not supposed to be implicit when you use filter"*
> **15:09:33** — *"dude thread filter is supposed to be loike another view on search results; same
> query"*
> **15:09:44** — *"thread agent is to supposed to be filter: me<>agent"*

**So this is not a design preference volunteered in the abstract — it is a bug report with the
correct behaviour attached**, which is the difference between "he asked for it" and "he told us what
it was supposed to do while it was failing in front of him."

Three defects, **all of which returned zero rather than an error, which is indistinguishable from a
quiet world.** Measured through the real MCP calls against the deployed testing server, before and
after.

1. **`thread(filter: "from:X")` was rewritten to `me <> X` before it ran.** For a freshly minted
   caller that is zero for every X. Measured: `from:fleet:0a554e63` → 0, while `from:… | to:…` → 300+
   over the same window. The rewrite is deleted; the warning it justified stays and now describes
   what was actually returned.
2. **`thread(agent: X)` resolved X to one id and queried that**, so it was a second path — an id names
   one agent, and a name that has been handed on reached only its current holder. It is now literally
   `filter: "me <> X"`: same expression, same query.
3. **A name that also names a lineage resolved to that lineage's stack and nothing else**, because
   the branch returned before the name-history lookup below it. So `chief` found the agent holding
   the seat now and **nobody who held it before.**

`mcp-server/fleet-tools.mjs`, `server/lib/fleet-store.mjs`.

**The third was proven with a positive control, which is why it is trustworthy:** on the live server
the exact name `skip <> chief` returns 0, while the substring `skip <> hief` — which cannot reach the
lineage branch — returns the former holder's history, identical to `skip <> solved-non-problems` over
the same bounded window. A positional selector (`*chief[2]`) still counts against the stack alone,
since it addresses a seat.

**He asked for it** (quoted above, unverified by me). The commit says the test fails on the resolver
as it stands on `main` and passes with the change, with the interleaved A/B in the branch history
rather than only asserted. `74b101852`, `read-one-grammar`

### #112 [retained] A search for what you said all day returned one 28-minute conversation, and said nothing about the rest

**2026-08-18 21:44.** Same ruling as #111 — *"dude thread filter is supposed to be loike another view
on search results; same query"*, **verified: 2026-08-18 15:09:33 EDT to `bhief-of-staff`, two
sentences into a bug report you opened with "fucking search bug"** — and this is the other half of
it. **They were not the same query, and the way they came apart was the limit.**

`fleet-search` ran the filter **twice, in two languages.** SQL narrowed to the union of every agent id
the filter mentions, took the newest `limit` rows of that, and JavaScript applied the filter
afterwards. **So the page budget was spent on rows the filter was about to discard**, and what came
back was short — or empty — with nothing saying anything had been cut.

Measured on the deployed testing server before the change:

```
search(query: "from:skip", since: "1d", limit: 100)                    -> 75 rows
search(query: "from:skip", since 2026-08-18T08:00Z, before 09:00Z)     -> 205 rows
```

**The unbounded call's 75 rows were one 28-minute conversation with one agent.** Everything you said
to every other agent that day was missing from an answer that carried no warning, because the newest
hundred rows *involving* you were your exchange with the agent you were talking to at the time. The
bounded hour returns 205 because **the window, not the filter, did the narrowing.**

Same defect smaller: `search(query: "me <> chief-night", limit: 20)` returned **1 of the 2 messages**
in that conversation, the other 19 slots taken by session rows the filter then discarded.

The filter now compiles to a `WHERE` clause — new `server/lib/message-filter-sql.mjs` (238 lines) —
and goes into the query with the type and time bounds, so `limit` counts matching rows.
`server/lib/fleet-store.mjs`, `server/unified-server.mjs`.

**The JS evaluator stays the authority and still runs**, and the two are checked against each other:
`message-filter-sql.test.mjs` evaluates both over the same rows across eighteen filter shapes,
including negation and NULL senders, and requires them to select the same ids. **Compilation is
all-or-nothing, so a node type added later degrades to slow rather than to wrong.** The wire test is
a counterfactual rather than an assertion: without `messageFilterAst` passed it fails on the same
rows.

**He asked for it** (quoted above, unverified by me). **One known gap is written down where it
lives** — the id prefilter is a superset only while every mention is positive — and deliberately left
alone, because removing it turns a rarely-used negated filter into a scan of a 2.7 GB table.
`d725bc6d0`, `one-query-grammar-fix`

### #113 [should have been cut] A guard built to catch the exact bug that has shipped three times is invoked by nothing

**Found by `agent-ya3n`.** `bin/wire-boundary-guard.mjs` is **326 lines**, written to catch the
produced-here/consumed-there class — a field one side sends and the other never reads — after that
class had already shipped three times.

**Its own commit message says, in its own emphasis, "So this runs."** It does not.

```
$ git grep -n "wire-boundary-guard" main
bin/wire-boundary-guard.mjs:301:  console.log('wire-boundary-guard')     ← the only mention anywhere
```

Not in `npm run lint`, not in `lint:guards`, not in the release workflow. **Positive control:** the
same query for `websocket-boundary-guard` returns its two `package.json` entries, so the absence is
the tree and not the query.

**It is also not the only one.** The count of blocking calls in `#19` runs in `npm run lint`, and
`scripts/live-deploy.mjs` — the wrapper that puts code on your box — runs `npm run build` and nothing
else. **Two guards for two different classes, both correct, both never invoked on the path that
ships.** `74caf2378` / `01c2752f0`, `edits-dont-reach-the-file`

### #114 [should have been cut] Nine pieces of code write down whether your project built; nothing reads it

**Found by `agent-ya3n` while checking a number in #97.** Each project's `project.json` stores a
`buildStatus`. **Nine code paths write it** — `build-runner`, `build-markdown`, `build-qmd`,
`format-builders`, `classroom.mjs`, `build-worker` and the push route among them.

**Nothing reads it back.** Zero reads in `server/`, `daemon/` and `bin/`. **Positive control:** the
identical query over `cli/`, `mcp-server/` and `src/` returns 11 hits — and every one of those gets
its data from a route that has **already overwritten** the field:

```
server/routes/projects.mjs:186   listProjectsWithLifecycleStatus   { ...project, buildStatus: durableStatus.status }
server/routes/projects.mjs:359   GET /:name                        { ...project, buildStatus: durableStatus.status }
```

The stored value goes in with the spread and the computed one overwrites it. **So no HTTP route
exposes the stored field at all.**

**Why this is in the report rather than on the migrations list.** `0e76a1401` says *"160 projects
were in that state"* carrying a false `error`, which sounds like rows needing repair. **That number
is the commit author's and nobody has reproduced it** — the live API reports 3, and the two are not
comparable because the API serves the computed status.

**If a stored `error` reaches nobody, repairing those rows fixes nothing.** The work is deleting the
writes, not correcting the values. **What would change that**, and is not established: whether a
stored value reaches a person by some path nobody has found — a Yjs doc, a room payload, a saved
shape prop. `shared/shapes/doc-version-migrations.mjs:4` strips `buildStatus` out of shape props,
which points the same way without proving it. `0e76a1401`, `sync-manifest-reconcile`
