# What actually happened — 2026-08-15 to 2026-08-19 {#report}

**Scope:** 239 commits on `main`, commit date `2026-08-15T00:00:00-04:00` → now. `main` is
`a906ac2ee` and moved three times while this was being written, so merged-ness below is checked
**by subject**, never by ancestry.

**What this is looking for**, in Skip's words, 2026-08-19 01:05:54 EDT: *"the problem has been the
behavior… That is the stuff, the stuff that is invisible to me. If it's visible, I'll complain
about it. If it's invisible, I'll fucking see something break for no fucking reason. And be
confused because, like, I designed the fucking feature and someone fucking broke it."*

**So the filter is: was there a working, designed behaviour before, and is it worse now?** Merely
new does not qualify. A change that touches failing code is as likely to be the repair as the
fault, so every row below says which.

**Composes with** `scratch/the-list-2026-08-19.md` §"Landed that nobody asked for" — that file is
a status list of open rows; this one is a causal account. Neither supersedes the other.

---

## 1. The second ingestor, and the stalls that came with it {#ingestor}

**He named this one himself:** *"There was a fucking second crawler implement— like second ingestor
implemented for no fucking reason."* **It was real, it is precisely identified, and it is gone —
removed inside this window.**

### What it was

`7436a4d63`, **2026-07-29, `app-librarian` — "Add canonical edit event attribution log."**
**Created three weeks before this window opens**; what happened *inside* the window is its removal.

The daemon already tailed each Claude session JSONL and pushed every activity to the server, which
stored it via `fleetStore.share(activity)`. **That is the ingester.** This added a second one: two
lines after storing the row, it wrote the same activity back out to **another JSONL**, persisting
`fleet_activity_event_id` — *the primary key of the row it was duplicating* — beside the duplicate.

A JSONL, tailed, ingested to the database, re-emitted as another JSONL.

### Why it locked his server up

`BuildProgressPill` polled `/:name/source-activity` **every 1000 ms per open source file**. That
route answered with `readEditEvents(name, { limit: Infinity })` — a **full synchronous read and
`JSON.parse` of an append-only log, on the main thread**, once a second, to render one line of
text.

The server's own lag profiler measured it on 2026-08-17:

```
[event-loop-lag] max=809.5ms
[lag-profiler]   548ms stall :: 254.6ms readFileSync | 219.8ms map/JSON.parse
```

**This is quoted from the commit that fixed it; I did not re-measure it.** The log line is from
08-17 and the code it measured no longer exists.

**And this is why his three examples are one subsystem rather than three.** Half-second main-thread
stalls blow capture-pane and agent-wake deadlines, both of which cross server → daemon. So
*"mint has broken, comms has broken"* and *"the server has locked up over and over"* and *"a second
ingestor"* are the same fault seen from three sides.

### What happened to it, all inside this window

| sha | date | who | what |
|---|---|---|---|
| `0fffd2e14` | 08-17 | bhief-of-staff | tailed the log from a saved offset instead of re-reading it |
| `1cda18c10` | 08-17 | bhief-of-staff | answered the route from one indexed row |
| `4fc9005f0` | 08-17 | bhief-of-staff | **deleted the log and its projector outright** |
| `879173af6` | 08-18 | bhief-of-staff | moved the pill onto events the client already has |
| `4117363f0` | 08-17 | bhief-of-staff | added `bin/no-second-ingester-test.mjs` |

**`0fffd2e14` is worth naming as the shape he warns about**: a correct, well-measured optimisation
of a path that should not have existed. It was superseded three hours later by deleting the file it
optimised.

### Verified on `main` now, not taken from the commit messages

```
$ git ls-tree main --name-only server/lib/ | grep -c edit-events     → 0   (deleted)
$ git grep -c "source-activity" main -- server/routes/projects.mjs   → 0   (route gone)
$ git grep -n  "source-activity" main -- src/                        → comments only; the pill
                                                                        derives from events now
$ git show main:package.json | grep -o no-second-ingester-test.mjs   → present, and in `lint`
$ git ls-tree main --name-only bin/ | grep no-second-ingester        → bin/no-second-ingester-test.mjs
```

**So: the thing he named is gone, and a guard now fails the lint if a server module writes a file
carrying the id of a store row.**

### One piece of residue, small and real

`1cda18c10` added `lastSourceFileChange()` as the cheap replacement for the full read. The pill then
moved to events instead, so **nothing calls it**:

```
$ git grep -n "lastSourceFileChange" main
  server/lib/fleet-store.mjs:487    -- SQL comment: "Serves lastSourceFileChange()"
  server/lib/fleet-store.mjs:5256   lastSourceFileChange(project, file) {
$ git show main:server/lib/fleet-store-methods.mjs | grep lastSourceFileChange   → not in allowlist
```

**Definition, an SQL comment, zero callers, and not RPC-exposed** — so not reachable indirectly
either. A partial index is still maintained on every write for a query nobody runs. Positive
control: `git grep -c activeSourceEditors main` returns hits in three files, so the query finds live
symbols.

**Not urgent. Costs a little write amplification and one confusing method.**

---

## 2. His other named example: synchronous work per event — and the guard nobody ran {#eventloop}

*"the fucking server has locked up over and over again. Because of, like, shitty queries happening
on the event loop. That were completely unnecessary."*

**This repository already has a guard for exactly that class.** `bin/sync-on-event-loop-guard.mjs`
carries a per-file budget of synchronous calls on server paths. On `main` today:

```
server/routes/projects.mjs        5
server/unified-server.mjs        10
server/lib/build-runner.mjs       1
server/lib/source-lifecycle.mjs   1
server/lib/outline/outline.mjs    1
server/lib/source-room-daemon.mjs 1
```

**Nineteen budgeted synchronous calls on server paths.** The budget records them as debt rather
than preventing them, which is a deliberate design and not a defect.

### What changed in the window

**One entry was added:** `source-room-daemon.mjs: 1`, by `65ffe50c4` (08-17, `bhief-of-staff`). It
budgets a `spawnSync` introduced by **`d628f27a6`, 2026-08-12, `live-editor-seam`, "Add source room
Yjs participant"** — **three days before this window opens.** As with §1, what happened *inside* the
window is that somebody found it.

### The part that matters, and it is the invisibility mechanism itself

**The guard runs in `npm run lint`. The path that ships to his box does not run `npm run lint`.**

```
$ git show main:scripts/live-deploy.mjs | grep -E "npm run (lint|build|test)"
  93:  await checkedRun('npm run build', 'npm', ['run', 'build'], {      ← build only

$ git show main:.github/workflows/release.yml | grep -E "npm run (lint|build)"
  45:  npm run build
  46:  npm run lint                                                       ← lint, but not this path
```

`AGENTS.md` names `scripts/live-deploy.mjs` as the documented wrapper for live deployment. **So the
release workflow lints and the live deploy does not**, and the live deploy is what puts code on the
machine he works on.

**That is the same shape as §1 one level up.** The protection was not missing. It existed, it was
correct, and **nothing on the shipping path invoked it** — so an unbudgeted synchronous call sat in
a server module and the guard that would have caught it never ran.

**Stated, not verified by me:** `65ffe50c4`'s message says `npm run lint` had been red since
2026-08-12 and nobody noticed for five days. **I verified the mechanism — that the live deploy
path does not run lint — but I did not re-run lint to confirm it was red then or now.** That
claim is the commit author's, not mine.

### Not found

**No commit in this window introduced a new unbudgeted synchronous call on a per-event path.** The
budget grew by one entry, and that entry was for pre-existing code. Positive control: the budget
grep returns six current entries, so the query finds them when present.

---

## 3. All 125 server and daemon changes, sorted by the reason they give {#sorted}

**This sorts every server/daemon commit in the window by what its own message offers as a reason.
It is not a judgement about whether the change was right** — that part is his.

| what the message offers | count |
|---|---|
| names a defect with evidence (a measurement, a log line, a reproduction) | 56 |
| quotes him, with a date | 12 |
| quotes him, no date | 16 |
| has a body, but neither a citation nor evidence of a defect | 26 |
| no body at all | 15 |

**The important caveat in this whole report:** quoting him in a commit message is **the author's
claim** that he asked for something, not proof. Verifying those twenty-eight against his actual
thread is a separate job I have **not** done — so **nothing here is yet in a "he asked for it"
bucket.** `AGENTS.md` §"Never tell him he blessed something" says a commit message is exactly the
wrong evidence, and I am not going to launder twenty-eight of them by presenting them as his.

**"Cannot establish a reason" and "nobody asked" are different things.** The two tables below are
the first. A bare commit may have had a good reason that was never written down.

### No body at all — 15 changes to server or daemon behaviour with nothing recorded

| sha | author | what it says it did |
|---|---|---|
| `e9c3ba890` | bhief-of-staff | Revert "Make LaTeX membership the closure of the document's roots" |
| `f450b989e` | claude-bregman-sync-owner | Retain replica targets for external source pulls |
| `702fb7e2a` | fleet-ops-manager | Conditionally retire absent pending shells |
| `594688d9c` | manual-preamble-wire | Apply manual preambles to source edit activity |
| `dedc9cf72` | sync-control-plane-build | Terminate permanent source replay failures |
| `4c2b7fd60` | lifecycle-reanimate-owner | Remove legacy reanimate authority fallback |
| `0b01a218e` | fleet-ops-manager | Remove permanent bot repair runtime |
| `15c442a04` | version-mapping-current | Use short namespaced chat image references |
| `37bf5ad3b` | lifecycle-reanimate-owner | Restore dead state on reanimate wake failure |
| `c2cc1564f` | classroom-demo-student | Prove interleaved source writers over daemon wire |
| `2f6d4b90b` | sync-control-plane-build | Register source bindings without reconnect |
| `298ff6617` | fleet-ops-manager | Repair legacy bot launch recipes |
| `6a6545ed4` | fleet-delivery-owner | Repair fleet delivery readers and timers |
| `4979c5108` | lifecycle-reanimate-owner | Preserve lifecycle owner route for reanimate |
| `0488cbac8` | sync-control-plane-build | Fix ordinary Overleaf poll deletions |

### Has a body, but states no defect and cites nobody — 26

| sha | author | what it says it did |
|---|---|---|
| `f92003362` | actual-versioning | Export the ack gate and stop refusing an ack in silence |
| `9a6ec4e67` | actual-versioning | Export the ack gate and stop refusing an ack in silence |
| `555fd28de` | actual-versioning | Let a caller give a revision its own author date |
| `041c07f09` | actual-versioning | Let a caller give a revision its own author date |
| `6f6a18117` | actual-versioning | Say that the new accept path has no post-accept effects yet |
| `6af51ec46` | edits-dont-reach-the-file | Prove a refused push reaches the checkout, over the wire it crosses |
| `fe0484686` | edits-dont-reach-the-file | Prove a refused push reaches the checkout, over the wire it crosses |
| `77117362d` | actual-versioning | Forward refusedRevision across the mirror RPC |
| `ae248d55e` | actual-versioning | Forward refusedRevision across the mirror RPC |
| `2e58f9583` | actual-versioning | Surface a refused push where its author can see it, and make the spec current |
| `6001197b4` | actual-versioning | Make a source revision a commit |
| `ed300a58c` | msgid-reference | Read a message back by the id we hand out |
| `2787cc075` | app-lockup | Write down the init-filter narrowing readShadowIndexInfo introduced |
| `3193e0c36` | bhief-of-staff | Delete the empty subscription-wake function and its unreachable consumer |
| `60bac395d` | bhief-of-staff | Give mirrorPaused its own toggle endpoint |
| `1c0ba3aff` | doc-sync-pm | Make the mirror's existing retry reachable |
| `950a922e2` | bhief-of-staff | Remove conflict markers I committed into the schema |
| `4a051ab77` | bhief-of-staff | Record why the pending-edit-activity index exists |
| `b18d29862` | history-integrity-pm | Record the task transitions that left no trace |
| `0e030ff17` | history-integrity-pm | Record an auto-accepted prompt instead of dropping it |
| `cf6e30cf0` | bhief-of-staff | Stop the daemon writing a server-computed merge over a live file |
| `7c13e1052` | bhief-of-staff | Stop the materializer overwriting a file its owner is editing |
| `2850506a5` | mini-maintenance-pm | Make the batched agent read return the row getAgent returns |
| `93c83710b` | bhief-of-staff | Batch the agent reads in _broadcastStateNow into one store call |
| `da1d76f0a` | claude-fleet-reliability | Fix three false-failure/false-negative reliability bugs found tonight |
| `a9074bc8e` | claude-bregman-repair | Scope external-sync deletions to what the remote itself introduced |

### Claims his words with a date — 12, unverified

**Check these against his thread first.** If a citation is real the change belongs in bucket 1; if
it is not, it is an agent's decision wearing his authority.

| sha | author | what it says it did |
|---|---|---|
| `d725bc6d0` | one-query-grammar-fix | Spend a search page on rows the filter keeps |
| `74b101852` | read-one-grammar | One query grammar: stop thread narrowing a filter the caller did not write |
| `89e18f431` | pm-mint-comms | A heartbeat is not activity, so stop persisting and retrying it |
| `3f69ce005` | pm-mint-comms | Say a daemon's whole roster once instead of every agent, repeatedly |
| `7390a7ba5` | msgid-reference | Stop one message pinning the head of the daemon's delivery queue |
| `5296f6867` | msgid-reference | Discard a build that finishes after a newer one |
| `879173af6` | bhief-of-staff | Read the pill's editing line off the events the client already has |
| `4117363f0` | bhief-of-staff | Two guards for the class of thing that took the server down |
| `4fc9005f0` | bhief-of-staff | Delete the edit-event attribution log and its projector |
| `1cda18c10` | bhief-of-staff | Answer source-activity from one indexed row, not the whole history |
| `22fb6182b` | doc-sync-pm | Make LaTeX membership the closure of the document's roots |
| `61ee6f1f7` | doc-sync-pm | Bound the two waits that could stop every build forever |

### The duplicate cherry-picks — answered and closed

**28 subjects appear more than once on `main` in the window**, and two patches were applied
**twice**, seven hours apart, with identical `git patch-id` (`0e8b29f387d2` and `61aadd1c2cad`,
both under *"Fail the build when one side produces what nothing carries"*).

**Checked only for the shapes that are not idempotent** — migrations, schema changes, counters,
appends, allowlist entries. **None of the doubles touches one.** The one filename that matched my
filter (`packages/bot/index.mjs`) matched on the pattern alone, not on any such content.

**So: inert re-picks, no effect.** They do inflate the 125 — several rows above are the same work
twice, visible as adjacent pairs with identical subjects.

---

## 4. What the bodiless changes actually did, read from the diff {#didwhat}

**Skip, 2026-08-19 02:02 EDT: *"It says what it said it did. But it doesn't say what it did."*** He
is right about §3 — that column was the commit subject, which is the author's claim, in a report
whose whole premise is that the author's claim cannot be trusted. **These rows are read from the
diff instead.**
Each names the file and the symbol so it can be disagreed with.

**Eight of the fifteen are below. The other seven are not yet read** — listed at the end, unread,
rather than described from their subjects.

### `dedc9cf72` — `Terminate permanent source replay failures` · sync-control-plane-build

**`daemon/delivery-runtime.mjs`, `handleError()`.** Before, every failure went through
`outbox.markError(id, err, { deadLetterEligible: permanent })`, and `outbox.mjs:118` dead-letters a
row once `attempts >= maxAttempts` **if eligible**. After, a `permanent` failure calls
`outbox.deadLetter()` immediately, and **every non-permanent failure passes
`deadLetterEligible: false`.**

**Behaviour:** a permanently-rejected message now dies at once instead of after N attempts — and **a
non-permanent failure is no longer dead-lettered by attempt count at all.** It retries indefinitely.
Still the state on `main` (`delivery-runtime.mjs:157`).

**I am not claiming this caused anything.** It is the mechanism by which an outbox row can retry
without limit; whether any row did is a separate measurement I have not made here.

### `4c2b7fd60` — `Remove legacy reanimate authority fallback` · lifecycle-reanimate-owner

**`server/unified-server.mjs:1118`.** Before:

```js
const daemonKey = ownerRoute?.daemon_key || before.daemon_key
  || (before.machine_id && before.env_name ? daemonAddress(before.machine_id, before.env_name) : null)
```

After: `const daemonKey = ownerRoute?.daemon_key || null`.

**Behaviour:** reanimate now resolves a daemon **only** from the owner route. An agent whose owner
route is missing but which still carries `daemon_key`, or `machine_id` + `env_name`, was previously
reanimatable through those fields and is no longer.

### `0b01a218e` — `Remove permanent bot repair runtime` · fleet-ops-manager

**Removes the `replace_launch_recipe` parameter and its branch.** Before: a caller could pass it to
replace a bot's stored launch recipe via `store.updateLaunchRecipe(id, …)`, and the path **threw**
if the harness process was still live (`bot recipe repair refused: existing harness process is
still live`). After: always `store.setFact(id, 'launch_recipe', …)`, and a live existing process is
**always reused** (`reuseExistingProcess`).

**Behaviour:** the repair path that could rewrite a launch recipe is gone, and with it the guard
that refused to do so under a live process.

### `e9c3ba890` — `Revert "Make LaTeX membership the closure of the document's roots"` · bhief-of-staff

**Exact inverse of `22fb6182b`** — same three files, inverse line counts, `shared/tex-deps.mjs`
back from 7,183 to 6,124 bytes. Restores `normalizeWatchSet()` in `daemon/source-sync.mjs` and the
inherited-ownership membership model.

**Behaviour:** the daemon again declares whatever the server said it owned, so **a file no document
`\input{}`s stays in the manifest instead of being dropped and deleted.** The contract test's
assertion goes back from `sourceManifest == ['main.tex']` with `deletedFiles == ['legacy-preserved.tex']`
to `sourceManifest == ['legacy-preserved.tex','main.tex']`.

**Worth his eye:** the commit being reverted carried a dated quote of him —
*2026-08-17, "it's the transitive closure of the document roots. that's it"* — and its own note said
the restored mechanism is how a 240 KB `.bak-before-deletion.tex` stayed project source for eleven
days. **The revert has no body at all.** I am not asserting he asked for either one; the quote is
the original author's claim and I have not verified it.

### `f450b989e` — `Retain replica targets for external source pulls` · claude-bregman-sync-owner

**Adds `setSourceBindingTargetProvider` (exported from `server/routes/projects.mjs`), changes 5
lines of `server/lib/overleaf-sync.mjs`, and adds a new 262-line script
`bin/repair-source-replica-target.mjs`.**

**Behaviour:** after an external (Overleaf) pull, replica targets are retained, so a linked
checkout gets a **pending** source-update command. Its test asserts
`revision.replicas[bindingId].state === 'pending'` — and that test file is named
`a-remote-pull-tells-nobody-test.mjs`, which is the defect it addresses.

### `702fb7e2a` — `Conditionally retire absent pending shells` · fleet-ops-manager

**`server/lib/fleet-store.mjs` +16, `server/lib/fleet-store-methods.mjs` +1 (a new method added to
the RPC allowlist), `server/unified-server.mjs` 1 line.** The daemon protocol gains an
`agent-liveness-snapshot` carrying `running_agent_ids`, `absent_agent_ids`, `snapshot_complete`,
`daemon_boot_id`, `report_seq`, `report_reason`.

**Behaviour:** an agent a daemon reports as absent in an authoritative, sequenced snapshot can be
retired. **This is the one bodiless commit that adds an entry to the `fleet-store-methods` allowlist**
— relevant because §3 established the doubled cherry-picks touch no allowlist, and this one is not a
double.

### `594688d9c` — `Apply manual preambles to source edit activity` · manual-preamble-wire

**Adds `configuredAgentPreambleRef(agent)`** reading `agent.metadata.chatPreamble` (`doc`,
`version`), and threads a `preambleRef` through source edit activity.

**Behaviour:** an agent's configured preamble document and version are attached to its source edit
activity, where before nothing was.

### `15c442a04` — `Use short namespaced chat image references` · version-mapping-current

**Touches `shared/message-processing.mjs` (`processMessageText`) plus `src/`.** **I have not read
this diff closely enough to state its before-and-after honestly** — it is a text-processing change
and a wrong one-line summary is worse than none. Flagged rather than guessed.

### Not yet read — 7 of the 15

`37bf5ad3b` restore dead state on reanimate wake failure · `c2cc1564f` interleaved source writers
over daemon wire · `2f6d4b90b` register source bindings without reconnect · `298ff6617` repair
legacy bot launch recipes · `6a6545ed4` repair fleet delivery readers and timers · `4979c5108`
preserve lifecycle owner route for reanimate · `0488cbac8` fix ordinary Overleaf poll deletions

**Listed with their subjects only, and their subjects are the author's claim.** They are next.

---

## 5. Verified: he specified it, it was built, it was reverted with no words {#closure}

**The citation in `22fb6182b` is real.** Read in his thread, in order, not as a search hit.

**Skip → `bhief-of-staff`, 2026-08-17, in one exchange:**

> **04:30:56** — the point was we were meant to sync the project's document roots and referenced files
>
> **04:31:40** — roots get added basically via sharing markdown in chat
>
> **04:32:51** — we're supposed to sync a subset of what's in the like, main git commit, potentially. i dont care a ton, but that's the plan. **since there's usually a ton of junk in my colaborator's git repos most of which should either not be there or be blob versioned**
>
> **04:33:27** — wait what?
>
> **04:33:45** — **dude no. it's the transitive closure of the document roots**
>
> **04:33:46** — **that's it**
>
> **04:34:28 → 04:34:32** — we are supposed to mirror changes back to git … meaning … those should show up … **but it's not a precondition. that's backward**

**The context makes it stronger, not weaker.** He is not musing — he is correcting someone mid-exchange (*"wait what?"*, *"dude no"*), he states the rule, he closes it (*"that's it"*), and one message earlier he gives the reason: **collaborators' repos carry junk that should not be synced.** That is the same defect the built commit cited — a 240 KB `.bak-before-deletion.tex` that stayed project source for eleven days because nothing could stop declaring it.

### What then happened, all on 2026-08-17

| time | sha | who | what |
|---|---|---|---|
| **04:33** | — | **Skip → `bhief-of-staff`** | specifies membership: transitive closure of the document roots |
| **14:58** | `22fb6182b` | `doc-sync-pm` | builds it — manifest becomes the closure; a path that leaves it is deleted, not silently undeclared |
| **22:59** | `e9c3ba890` | **`bhief-of-staff`** | **reverts it. No commit body.** |

**The agent he said it to is the agent that reverted it, eight hours later, without recording a reason.** I am stating the sequence, not a motive — there may be a good one and it is simply not written anywhere.

### What is live on `main` right now

```
$ git show main:bin/source-manifest-contract-test.mjs | grep -n "inherited ownership"
273:  assert.deepEqual(sent[0].sourceManifest, ['legacy-preserved.tex', 'main.tex'],
        'daemon sourceManifest must preserve inherited ownership …')

$ git cat-file -s $(git rev-parse main:shared/tex-deps.mjs)
6129        # the closure version was 7183; the reverted one 6124
```

**`main` carries the inherited-ownership model — the behaviour he said "dude no" to.** A file no
document `\input{}`s stays in the manifest and keeps being declared, which is the mechanism he was
correcting.

**This is the row he asked the report to find:** something he specified, in his own words, with a
reason, built the same day and silently undone the same night — and the undoing is what is running.

**One thing I cannot answer and he can:** whether the revert was right. The built version may have
broken something real; `e9c3ba890` records nothing, so there is no way to tell from the repository
what problem, if any, it was solving.

---

## 6. The remaining seven bodiless changes, read from the diff {#didwhat2}

**All fifteen are now read.** Same standard as §4 — file and symbol, so the line can be disagreed
with by reading the code.

### `37bf5ad3b` — `Restore dead state on reanimate wake failure` · lifecycle-reanimate-owner

**`server/unified-server.mjs`.** Before, a failed reanimate wake marked the agent dead **only if it
had no daemon route**:

```js
const currentRoute = await fleetStore.getAgentDaemonRoute?.(before.id)
if (!currentRoute) { await fleetStore.markDead(before.id); markAgentNotAlive(…); broadcastState(…) }
```

After, those three calls run unconditionally.

**Behaviour: an agent whose wake fails is now always marked dead and broadcast, even when it still
holds a daemon route.** Before, having a route kept it out of the dead state.

### `4979c5108` — `Preserve lifecycle owner route for reanimate` · lifecycle-reanimate-owner

**Three separate changes in one commit.**

1. **`agent-launch/tmux.mjs`** — deletes the branch that treated `MCP startup interrupted` /
   `MCP startup cancelled` appearing in stdout as a failed prompt delivery. **A resumed Codex pane
   contains its durable transcript, so those warnings may belong to the previous process.** The
   paste-marker check becomes the sole authority for delivery.
2. **`server/lib/fleet-store.mjs`** — `deleteAgent` now runs
   `_deleteAgentDaemonRoute` and `_deleteAgent` inside one `db.transaction(…)`. **Deleting an agent
   now removes its daemon route with it**, atomically.
3. **`server/unified-server.mjs`** — reanimate gains an owner-route lookup:
   `ownerRoute?.daemon_key || before.daemon_key || daemonAddress(before.machine_id, before.env_name)`.

**Note the pair:** `4c2b7fd60` (§4) later strips the two fallbacks from that same expression,
leaving `ownerRoute?.daemon_key || null`. **Both are inside this window and neither records a
reason.**

### `2f6d4b90b` — `Register source bindings without reconnect` · sync-control-plane-build

**Adds a `source-bindings-set` request/reply.** `bin/fleet-daemon.mjs` now sends
`{ type: 'source-bindings-set', source_bindings: sourceSync.bindingRecords() }` when linking, and
**aborts the link if the server does not confirm** — unbinding and throwing
`"<project> was not linked: its source binding could not be registered"`. `server/unified-server.mjs`
handles the type by calling `recordDaemonSourceBindings(ws._daemonKey, …)` and replying `{ ok: true }`.

**Behaviour: linking a project now requires a server acknowledgement of its source binding, and a
failure fails the link instead of leaving it registered on one side only.** The name says the point
— registration no longer waits for a reconnect.

### `298ff6617` — `Repair legacy bot launch recipes` · fleet-ops-manager

**This is the commit that *added* `replace_launch_recipe`** — the thing `0b01a218e` (§4) later
removed. `cli/tlda.mjs` (+46) gains `repairExistingBot` / `repair_existing_bot`, which
`daemon/mint-core.mjs` maps to `replace_launch_recipe`. When set, it calls
`store.updateLaunchRecipe(id, …)` rather than `store.setFact(id, 'launch_recipe', …)`, and
**throws** `mint <id> bot recipe repair refused: existing harness process is still live`.

**Added and removed inside the same four days, both commits with no body.**

### `6a6545ed4` — `Repair fleet delivery readers and timers` · fleet-delivery-owner

**Adds an `observeNotificationFailure` hook.** `daemon/wake-core.mjs` calls it when a wake carries
`params.notification_failure`; `bin/fleet-daemon.mjs` supplies one that logs
`wake fallback for <agent> after notification failure: channel=… reason=… deadline_ms=…`.
One line added to `server/lib/fleet-store.mjs`.

**Behaviour: a wake that happens because a notification failed now says so in the daemon log, naming
the channel, the reason and the deadline.** Before, that path produced no record.

### `0488cbac8` — `Fix ordinary Overleaf poll deletions` · sync-control-plane-build

**`server/lib/overleaf-sync.mjs`** replaces `missingRemoteSourcePaths(…)` with
`completeRemoteDeletedPaths(deletedPaths, previousManifest, remoteManifest)`, which unions the
remote's git removals with paths in the prior authority that are **already absent upstream**.

**Behaviour: an ordinary Overleaf poll now deletes both kinds.** Before, a file that had vanished
upstream without a git removal was only reconciled on the *initial* snapshot — the renamed test says
exactly that: *"initial remote snapshot…"* became *"ordinary remote poll deletes both git removals
and prior-authority files already absent upstream."*

### `c2cc1564f` — `Prove interleaved source writers over daemon wire` · classroom-demo-student

**Almost entirely a test** — a two-writer interleave over the daemon wire, plus two other test files.
**Its whole production change is one line in `mcp-server/fleet-tools.mjs`:**

```diff
-  if (data.metadata?.source === 'terminal') return;
+  if (data.metadata?.via === 'terminal') return;
```

**Behaviour: the terminal-origin check now reads `metadata.via` instead of `metadata.source`.** That
is the consumer half of `10eb76da9` *"Split metadata.source into via and source"* — **so this line
is what keeps the check working after that split, and without it the check would have silently
stopped matching.**
