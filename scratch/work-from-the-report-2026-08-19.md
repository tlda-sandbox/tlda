# Work from the report, 2026-08-19 04:05 EDT {#work}

**Every item here exists because reading the report produced it.** Owner and state on each row.
`main` is `3f95903ba`. Nothing below is deployed.

## Rulings he gave tonight, being implemented

### Death is a flag in the database, set only explicitly — `agent-iki4`, in progress

Nothing infers `dead` from a failure. Both inferred writers are inside `reanimate`; a failed
reanimate leaves the agent **hibernating**, and the error says *"the wake phase of the reanimate
failed. Agent left hibernating."*

**Also his, same area:** `wake` refuses a dead agent; `dead` and having a process are mutually
exclusive. **Open and his to answer:** whether a never-inhabited reserved shell counts as an agent
— five sites turn on it.

### The bot recipe goes — `agent-iki4`, decided, not yet cut

Six fields duplicate `bots.yaml`: `botScript`, `botName`, `botPidFile`, `botHeartbeatFile`,
`botWaitChannel`, `botEnv`. Wake resolves them from the declaration instead.

**Not the whole `launch_recipe`** — 29 production references, and it is how `wake` relaunches every
agent. Deleting it would stop claude and codex agents waking. Established before cutting.

### LaTeX membership is the closure of the document roots — `actual-versioning`, not started

His rule, 2026-08-17. Implemented for markdown, **not for LaTeX** — `\input{}` is not followed at
all; membership is a directory walk plus an extension test.

### You cannot test for someone having written bad code — done

`bin/no-second-ingester-test.mjs` deleted and unwired from `lint` and `lint:guards`. Guidance
written into `AGENTS.md`: a test establishes a behaviour, not the absence of a thing nobody has
written; when something should not exist, delete it and say so in the commit.

## Deletions

| what | state |
|---|---|
| `bin/no-second-ingester-test.mjs` + its two lint entries | staged, `bhief-of-staff` finishing |
| `lastSourceFileChange()` and `idx_events_source_file_activity` — zero callers, index maintained on every write | staged, same |
| `removeAgent` off the RPC proxy surface | **done**, `b39e4a9d0` |

## Findings with no owner yet

**One fact, three encodings — the daemon route.** `ownerRoute?.daemon_key || before.daemon_key ||
daemonAddress(machine_id, env_name)`. His words: *"27 ways of encoding the same thing, and that's
the problem."* The fix is one encoding, not a better precedence order.

**Recordings are unreachable from the document view.** `71c56104a` removed `RecordingsButton` from
both document chromes with an empty commit message; nothing renders it on `main`.

**A transient delivery failure retries forever.** `daemon/delivery-runtime.mjs:157` marks every
non-permanent failure ineligible for the attempt cap. `pm-mint-comms` investigating what
"permanent" means and whether anything is currently in that state.

**The guard that counts synchronous server calls is not run by the deploy path.**
`bin/sync-on-event-loop-guard.mjs` runs in `npm run lint`; `scripts/live-deploy.mjs` runs only
`npm run build`.

**6.6 seconds to accept twenty small files**, in both the old and new accept paths. Not git, not
spawns. Nobody has looked; it is invisible because nothing existed to compare against until a
second path was built.

**Activity cards last one render.** ~8 a minute mount in his session and the count present was
never above 1 across 42 samples, because his panel holds 3–13 rows. **Open on him:** whether the
chat he uses is on the `quiet` rung, which suppresses activity entirely.

## Sync

**Integration, then deploy — `actual-versioning`.** The two branches merge cleanly with each other
and both conflict with `main`; one conflict is a genuine opposition rather than a textual clash.
**Conformance passed the six departures.** The strip must not ship without the accept branch: it has
no three-way merge, so same-path concurrent edits would silently lose one.

**Queued on that same deploy:** sampling profilers in six isolates, including the store worker and
`project-files-store.worker.mjs` — the latter has never been profiled and carries a measured
134-second single call.

## The report itself

103 of 125 server/daemon entries unwritten — `audit-2wk`. The 46 UI commits — `agent-i3jm`.
Marking `[gone]` on facts only: the code is not on `main`, or a named later sha undid it.

---

# Added 2026-08-19 04:35 EDT by `chief-night` (the seat, formerly `chief-dawn`) {#0435}

## His instruction on the report, given at 04:29–04:30 EDT

> I'm going to go. And when I come back, you're going to have marked things that are fucking part
> of the old fucking sync system part of the old fucking sink system, plus a disposition:
> trashed | erroneously retained | useful and retained

> have it done by someone who works on the new sync system

Owner: `strip-old-sync`, woken for it because they did the strip. Appended, not edited — his
append-only rule stands. **This is a different question from `audit-2wk`'s appended section**,
which answers *does the strip delete this code*; a row can survive the strip and still be
`erroneously retained`.

## Three findings from `app-chief4-2`, recorded before it stood down — no owner yet

Verified by that agent from the heartbeat files and the project record, not from the noticer.
**Not independently re-measured by me.**

**Todd is alive and deaf, and the mechanism is located.** `/Users/skip/.config/tlda/todd.testing.heartbeat`
shows 114 distinct fleet-event ids across 200 beats, then a `ws-open` at 03:44:56Z with
`lastFleetEventId: 0` and every beat after it still 0. **The reconnect resets the cursor instead of
restoring it.** Process alive, pid 11804, ~18h. **Do not restart it** — a restart silences the
notice storm and destroys the evidence. This is also why Skip's own trial, *"one line to confirm
Todd hears you"*, has sat unanswered: the silence is the trial's result.

**`debt` is a different failure under identical noticer wording.** Todd beats on `bot-watch` with a
pinned cursor; `debt`'s last beat was `reason: fleet-event`, `eventType: projects-updated`, and then
it stopped writing at all. Both processes alive, so neither is a restart case. One wording, two
causes.

**`talk-opening` — a cleared check that means dropped, not resolved.** `push-liveness` raised 04:09
and cleared 04:24 with `buildStatus: unknown`, `lastBuild 2026-08-04T10:38:51Z` and
`lastEditedByAt 2026-08-03T07:05:17Z` all unchanged. The check fires on *source activity arriving*
AND *accepted revision not moving*; the revision never moved, so what changed is that the edits
stopped arriving. **Whether anything of his was lost is not established** — it could be in a local
checkout, a browser buffer, or nowhere. The project itself has not been edited since 08-03.

## One on-call

Five agents held `on-call` at 04:27 — `claude-chief`, `app-chief4-2`, `chiefsoso`,
`bhief-of-staff`, and the seat. Stripped from the other four on his instruction and all four stood
down. The seat holds it.

## WHERE THIS STANDS, 2026-08-19 07:05 EDT {#standing}

**Everything is stopped except sync.** His words, 06:49–06:57 EDT:

> Get me a sync that does something at all and doesn't fucking deadlock and doesn't destroy code. And
> I will be happier than I am now.

> If sync doesn't work, I don't have an app. If sync does work, I do have an app.

> **I will not write another fucking line of text until I am on this new fucking sync.**

> Sync has to happen. It doesn't have to have the best fucking priority queue. **Everything else can
> just stop.**

**And a budget:** *"you have 2% of the big claude max weekly budget + $50 before stuff stalls out."*

**The three gates, and they replace the 169-row conformance list as the release bar:**

1. **It works at all** — **MET, 07:04, `a27aa6dda`.** An edit typed on one machine read back off
   another machine's disk, twice, on a fresh project.
2. **It does not deadlock** — open. `blocked` is the state to look at: 6 occurrences on both trees and
   the design has no terminal state.
3. **It does not destroy code** — open. Includes his two instructions from 05:14 and 05:18: the
   landing path **commits the working copy before merging**, and **waits for a quiet moment when a
   human is typing**.

**Running: `actual-versioning` (building) and `agent-tx07` (holding the design against the code).
Nobody else.** Fourteen agents stood down at 06:58, each having committed and named its branch.

**Verification standard, his, and it retires the old caveat:** *"working code that works on a fucking
new project."* **Nothing of his is ever the test case**, and *"not run against his real papers"* does
not appear in a report again. See `AGENTS.md` §"NEVER DISCUSS HIS PAPERS."

**On `main` and undeployed: 26+ commits**, including everything he reported tonight and the
death-is-a-flag cut (`3f8bc031f`). **He has said not to deploy now** — it all goes out with sync.

## THE SYNC RELEASE IS STOPPED, 2026-08-19 05:15 EDT {#release-stopped}

**Nothing shipped.** The deploy repo is still `f94c5b95`; the box is still serving `f94c5b957`; no
lock held. A push of the merge commit `9cf1b1430` (worktree `~/worktrees/release-2026-08-19-sync`,
unpushed) timed out without landing before he ruled.

**He ruled against the design, 05:07–05:14 EDT:**

> This is not what I specified So tell the fucking agent who implemented it to either explain why or
> go fuck themself.

> So like, there was supposed to be, like, a rebase on server, but, like, no. Apparently.

> Because, like, what I'm seeing here, this new scheme where nothing has ever merged on the fucking
> server, is fundamentally, like, incompatible with our build system. And, basically, you can just
> get, like, rejected and rejected and rejected because other people are editing code. Like, you
> can't have a priority queue that works this way.

**`actual-versioning` answered and conceded all three. Their words: *"Nobody asked me for
fast-forward-only. I read §7.8 as the decision and never implemented 1492."***

**1. The server-side rebase — specified, half built.** Design `21eebd289`, quoting him: line 1492
**"Rebase when it is mechanical; refuse when it is a judgement"**; 1485 *"The server rebases the
losers and requeues them, in order"*; 1497 says the daemon needs no rebase logic on the common path
— and the rebase was built on the daemon, the side that doc rules out.

**And it is a regression, not a missing feature.** The older JSON carrier already rebases on the
server: `submit()` on a stale base derives the three-way and returns `accepted-clean-rebase`. The
new bundle carrier `acceptBundle()` marks refused and 409s. Same server, same file, two carriers,
one rebases. **The fix is calling what already exists.**

**2. The LaTeX closure.** *"Written and not connected"* is, in his words, broken. Being wired into
membership — server member set and daemon proposal — not noted in a doc.

**3. The landing path — his instruction reverses the shipped behaviour**, 05:14:

> if you have to do a merge, into a working copy that isn't committed, commit the fucking working
> copy and do a fucking merge. Right?

**So "stop, do not touch your file" is not what he wants.** Commit the working copy first, then
merge — safe *and* the file updates, instead of the checkout sitting between two revisions.
**This supersedes the materializer explanation given to him at 04:35 EDT**, which described the code
accurately and is now overruled.

**And he added the subtlety that makes 3 safe**, 05:18 EDT:

> Like, the subtlety is you don't want, like, mid keystroke. For shit to happen, like, for a fucking
> merge to happen, like, all of a fucking sudden.

> So just, like, wait for the fucking file to you know, like, just just find a moment. You know? It's
> like if if agents are editing, like, then you can just do whatever. Right?

**So: commit-then-merge, but not under his keystrokes — wait for a quiet moment in the file. If an
agent is the editor, do it immediately.** The wait exists only to stop text moving under a human
mid-keystroke. **How long a quiet moment is goes in the configuration file**, per his §"no magic
numbers" ruling an hour earlier.

**Order: 1, then 3, then 2. Nothing ships until 1 lands.**

## The build queue: a descendant is not a competitor {#descendant-not-competitor}

**His words, 2026-08-19 06:37–06:38 EDT:**

> Literally, if I submit three edits in sequence, you don't kill the fucking second and third.

> They're not invalidated by the first.

> Like, that was — I can't imagine that wasn't in the fucking specs. So tell the fucking asshole
> responsible for this. They need to do the fucking reading.

**The rule: cancellation applies to a competing base, never to a build that descends from the
winner.** Cancel-all is about builds that lost a race — different bases, only one can be head. Three
edits in sequence are not racing, they **descend**: edit 2 sits on top of edit 1, so when 1 wins and
becomes head, 2 and 3 are valid work **on the new head**.

**And the design's own argument for killing does not reach that case.** *"Letting one finish holds a
slot against the rebased resubmission that replaces it"* (design ~line 1670) is sound for a
competitor. **A descendant has nothing to rebase onto — it is already on the winner.**

**Owners:** `actual-versioning` checks whether the design already says it (he expects it does) and
quotes the line either way; `agent-tx07` rows it against every §10 row assuming cancel-all is
unconditional; `queue-theory` now has three cases to separate rather than two — supersession,
preemption of a worthless result, and preemption of a still-valid descendant.

### Withdrawn: the cancel-all question I put to him

**I asked him to choose between cancel-all and never-cancel-in-service at 06:12. That question came
from an incomplete read of his own design** — `actual-versioning` found the rebuttal 170 lines below
where they had stopped, and withdrew their recommendation:

> **Kill, do not let finish.** Once someone has won, no other in-flight build can — the winner is
> already head. So letting one run … **holds one of the `k` slots against the rebased resubmission
> that replaces it.**

> at `k = 1` … a collaborator with finished, buildable work never gets to run it while someone
> upstream keeps typing. **At `k ≥ 2` their build runs concurrently and promotes normally.** **So
> `k ≥ 2` is a correctness bound, not a throughput preference.**

**`buildMaxConcurrency: 2` ships commented out at `shared/config.mjs:371`, so the effective default
is 1 — the starving case.** Turning it on means two LaTeX runs on his box where there was one;
flagged to him rather than slipped in.

## Retention sweeps are held {#retention-held}

**His words, 2026-08-19 06:36 EDT, on report entries #64 and #65:**

> Hold this, like, 64/65. Shit, I'm pretty skeptical of the, like, just plan to, like, delete shit
> whenever the fuck you feel like it. But, like, I don't know, man. I don't have the energy to do all
> this bullshit.

**Nothing is deleted on a timer.** `daemon_outbox_processed`, `transport_operations` and
`daemon_rpc_executions` stay exactly as they are. **`daemon_outbox_processed` was measured at 6.4
million rows and 621 MB and its sweep is the only thing that has ever deleted from it** — so this is
a live disk exposure held open deliberately.

**And it does not come back to him entry by entry.** *What is allowed to delete data, and on whose
say-so* is one question; he has answered its general form tonight three times. **The collision
between that and disk gets designed once and put to him in one piece.**

**Approved deletions are a different class and stand:** a caller that no longer exists, a function
nothing calls, a write that destroys the record. Each commit says *who asked*.

## Overleaf is another working copy with another daemon {#overleaf-is-a-participant}

**His words, 2026-08-19 06:15–06:16 EDT, reading report entry #40:**

> Okay. Tell your fuckers that the fucking rule is: Overleaf is another fucking working copy with
> another fucking daemon.

> If anything is fucking different, for fucking Overleaf other than the way we fucking resolve
> conflicts, and the fact we fucking pull and push on the fucking server.

> Etcetera. Is it not in the fucking spec?

**So Overleaf is a participant, not a carrier with its own model.** The allowed differences are a
**closed list of two**:

1. how conflicts are resolved
2. that the pull and push happen on the server rather than on a machine

**Anything else that differs is out of spec.** The burden is to show a difference is one of those
two, not to show it is reasonable.

**What prompted it.** He asked what a manifest is doing in a system whose commit tree *is* the list.
Measured: `sourceManifest` 87 on `main` / 89 on the strip branch, `overleafSourceManifest` 4 on both
— threaded through `source-lifecycle.mjs`, `project-store.mjs`, `project-files-store.worker.mjs`,
`daemon/source-sync.mjs`, `overleaf-sync.mjs` and `shared/source-manifest.mjs`. **A manifest is a
second answer to what is in a project**, which is his 03:41 one-fact-one-encoding ruling in the most
load-bearing path in the app.

**Owners:** `actual-versioning` answers whether `overleafSourceManifest` is the conflict-resolution
difference in disguise or is out of spec, and puts the rule in the design doc. `agent-tx07`
enumerates every departure of the Overleaf path from the ordinary participant path and marks each
against the two. Both behind 7.3 and §10.

## Tasks he gave while reading the report, in his words {#his-asks}

**He asked at 04:39 EDT that these be written down as he says them:** *"You understand that you're
supposed to fucking write down what I'm fucking saying. Yes? As, like, these are additional
t[asks]."* Each row is his words, with the entry number he was on. **Append only.**

### From #29 — `search` must take an id

> Okay. So for 29, I think we need to go a little further.

> For 29, we need to have fucking search take an ID.

> It's like the easiest query in the world.

> And that goes for me and for you.

> It's just part of the fucking query syntax.

**So: both surfaces — his search in the app and agents' `search` — and it is a term in the query
grammar, not a separate parameter.**

**And the design point he raised on it a minute later, 04:39 EDT:**

> I mean, I guess the one issue is if search usually returns like a snippet instead of the whole
> thing. Then I guess that's not good. So I don't know. I don't know. Someone should think about
> that issue. More on 29. That's what I'm saying.

**The tension is real: an id is a reference, and dereferencing it to a snippet is not a
dereference.** He has not decided it — he asked that someone think about it. It belongs to whoever
builds the term, and the answer has to be settled before the term ships, not after.

**Entry #29** (`ed300a58c`, `msgid-reference`, 2026-08-18 01:18) added an `event-by-id` request:
the id the system hands out everywhere — `id:2923649` in `inbox()`, what `chat()` returns, what
`approval_id` and `amend_id` take — became readable back. **His ask is that `search` accept that id
too.** Owner: unassigned as of 04:41.

### From #30 — is the permission-prompt system even real

**His words, 2026-08-19 04:40 EDT:**

> My experience is that detect prompt basically doesn't work And the, like, cards it creates, like,
> are kind of unresponsive. So I'm curious about number 30. I definitely didn't ask for that. And
> that sounds nice, but I'm just like, is this system even real?

> So that's, like, a broader question that needs answering.

**Entry #30** is *"A permission prompt answered by the machine now leaves a record — it never did
before."* **He did not ask for it**, and his standing experience of the surface it records is that
prompt detection does not work and the cards it produces are unresponsive.

**So the question is not whether #30 records correctly. It is whether the thing being recorded
happens at all** — and a record of a mechanism that does not fire is worse than no record, because
it reads as coverage. Owner: `agent-p6mm`, 04:42.

### From #35 — no magic numbers, and he should not have to say it again

**His words, 2026-08-19 04:59 EDT:**

> Cool. So for 35, like, and maybe this is just like maybe I don't need to say this every fucking
> time anything happens. Values like this go in the fucking configuration file. They just be
> constants in code. There should not be magic numbers in the fucking code,

**Entry #35** hardcodes `MIRROR_ATTEMPT_TIMEOUT_MS = 60000` and `MIRROR_TOTAL_DEADLINE_MS = 150000`
at `server/unified-server.mjs:1529`, passed at `:1535`, consumed at `:1413`.

**This is already a standing rule** — it is a row on `the-list-2026-08-19.md` under Deploy and
infrastructure, marked `⏸` *"Zero magic numbers; limits in config files"*, tabled. **He has now said
it again, unprompted, reading a fresh instance.** The clause that matters is *"maybe I don't need to
say this every fucking time"* — it is general, not about these two constants.

### Raised, not specified — a dropped scratch card was supposed to make a HUD shape

**His words, 2026-08-19 05:0x EDT**, on the scratch/auxiliary-file removal carried in the sync
branch (`76e477ca7` + `5e8f968f8`):

> That's something I asked to be fucking removed.

> In fact, it was supposed to create something else to clarify. It was supposed to create a fucking
> HUD shape.

**The removal is confirmed by him and lands.** The second sentence is a separate thing — what
dropping such a card *should* do — and it is **raised, not specified.** Nobody is building it.
Recorded so it is not lost and not invented.

### From #30, answered — the permission-prompt system exists on both ends and is essentially not
working. `agent-p6mm` established it; see its report.

### From #31 — nothing in this app deletes anything

**His words, 2026-08-19 04:41–04:44 EDT:**

> Okay. Regarding 31, like, this is a rule we do not ever delete anything in this fucking app.

> Meaning, like, the problem is not lack of materialization. The problem is that someone fucking
> deleted fucking anything.

> So this should be, like, pretty easy to find out. As a broader investigation. Because you can just
> look for fucking SQL [delete statements]

**Written into `AGENTS.md` as §"NOTHING IN THIS APP DELETES ANYTHING", in his words**, directly
above §"Names and labels are one namespace". It is the general form of §"DEATH IS A FLAG IN THE
DATABASE".

**Two pieces of work, both `agent-gd1r`, 04:44:**

1. **Remove the hard deletes from the task table.** `removeTask()` and `pruneDoneTasks()` destroy
   rows whose `success_criteria`, `blocked_by`, `metadata` and timestamps have no other copy.
   `b18d29862` corrected the *comment* from *"cache, rebuilt from events"* to *"THE RECORD"* and
   changed nothing about the deletes — **it fixed the wrong half.**
2. **The tree-wide sweep he asked for:** every `DELETE FROM` and helper equivalent across `server/`,
   `daemon/`, `shared/`, `cli/`, `agent-launch/`, with `file:line`, table, caller, and whether
   anything else holds that data. Written to a file in `scratch/`. **Only the task-table ones are
   cut without my answer** — some deletes will be legitimate and the list is the deliverable.

## Correction to §"One fact, one encoding" in `the-list-2026-08-19.md` {#one-encoding-correction}

**That section's account of the daemon-route churn is wrong, and the corrected version is better for
the argument rather than worse.** Established by `agent-vtlr` against `main` = `35143d4e7`; full
report at `scratch/daemon-route-one-encoding-2026-08-19.md`.

- **The precedence chain is already gone from `main`.** `unified-server.mjs:1117` is
  `ownerRoute?.daemon_key || null` and a 409 naming `agent-route` as the repair.
- **`4979c5108` did not add the fallbacks.** Its diff is one line: the
  `|| before.daemon_key || daemonAddress(...)` tail was **pre-existing**, and that commit put the
  route table *in front* of it. `4c2b7fd60` then cut the tail. **Two steps of one migration, not two
  commits fighting.**
- **And the tail was dead when it was written.** The `agents` table has had no `daemon_key`,
  `machine_id` or `env_name` columns since `4cdbb55b8` (2026-07-28) dropped them at
  `fleet-store.mjs:845-849`. So `before.daemon_key` was `undefined` on every path from that date.

**What survives, and it is the same shape one layer down:** `permission_grants.machine_id` +
`.env_name` + `.daemon_key` (`agent-launch/permission-ledger.mjs:425-427`), on the side that is
actually authoritative. Needs a migration; a mistake there costs routes, not a display string.
**Separate task, unowned.**

Approved and in progress: dropping the split-then-rejoin of `route.daemon_key`
(`unified-server.mjs:481`, `:3323-3330`, `:3334`) and then the `machine_id`/`env_name` projection.
Behaviour-neutral.

## Activity cards — closed, and it is neither a setting nor a defect

Measured by `agent-sk2b` from Skip's own session (read-only CDP) plus the deployed bundle
`f94c5b957` / `/assets/index-Bd_rHazD.js`. **Not re-measured by me.**

**The `quiet` rung question is closed as *not* the cause.** His working panel
`shape:fleet-chat-0-skip-b4de2877` reads `data-composer-rail-current-value="agent"` — *"All traffic
for this agent"* — so `quietTrafficSuppressesActivity` (`shared/filter-semantics.mjs:326`) returns
false; it needs `trafficMode === 'quiet'` **and** a dm filter.

**Nothing drops or unmounts a card after one render.** Two sites in
`src/shapes/FleetChatShape.tsx` account for the low count, both working as written: the fold at
`3459–3466`, where consecutive activity from one agent accumulates and `flushActivity` (`3381`)
emits **one card per run**, keyed `activity:<first event id>` so it re-renders in place rather than
remounting; and virtualization at `2649–2656` with `ANCHORED_OVERSCAN_PX = 800` (`140`).

**The number that explains it: his panel is 510px tall and his message rows measured 817, 1024,
1443 and 3158px.** Activity cards measured 26–190px. One agent report can be six panel-heights, so
a card enters and leaves the window while a single neighbouring message fills the panel.

**"Never above 1 across 42 samples" is falsified** — 3 cards were observed in the DOM at once on
the first read, 2 on the next.

**One thing to write down, not a cause:** `3383`,
`if (!activityGroupHasVisible) { activityGroup = []; return }` discards a group unrendered, but
`3466` sets that flag true on every push, so the branch is **unreachable**. Dead code sitting
exactly where the next person hunting this will land.

**This is an argument for shorter agent messages, not for a code change.** His cards are being
pushed off his screen by the size of what agents write to him.

## Two observations parked, not chased

**One fact, two answers, during the rename.** `label` set the seat's friendly name to `chief-night`
and confirmed it; the very next `chat()` receipt named the recipient `chief-dusk`; the roster showed
`chief-night`. Cosmetic here, but **if `chat()`'s receipt caches the name rather than resolving it at
send time, any receipt naming a recipient can be stale** — and receipts are what agents read to
decide whether a message landed. Unestablished which surface was wrong.

**The login-timeout notice is not a defect.** Both agents minted at 04:31–04:33 were reported as
*"has not answered yet … did not log in before the deadline"* while both were live —
`tmux list-panes` → pane pid → `claude` with a node MCP child and `caffeinate`, the same signature as
a seated agent. The notice's own wording says *"it may still arrive"*, so it is accurate; **the
deadline is just shorter than claude's startup.** Recorded so nobody reports it as the mint/wake
defect, which is what happened during the handoff itself.
