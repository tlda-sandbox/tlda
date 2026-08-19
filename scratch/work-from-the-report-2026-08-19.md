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
