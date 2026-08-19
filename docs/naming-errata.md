# Naming errata

Names in this codebase that are wrong, with what they actually mean. Skip asked for this list
on 2026-08-12 after hitting one of them:

> that's just, like, stupid fucking naming. Right? And it's like, should we fix that? We should
> — if we don't fix that, we should at least add it to a list of things that are fucking bad,
> like naming errata.

**The list exists because a rename is often the wrong thing to do right now and the knowledge is
always worth having now.** A rename touching a dozen call sites in a live path is a real change
with real risk; writing down that the name lies costs nothing and stops the next person
inheriting the confusion.

**What belongs here:** a name that misdescribes what the thing does, collapses distinctions the
system makes elsewhere, or understates what it costs to call. **What does not:** a name someone
merely dislikes, or a name that is simply old — see `AGENTS.md` §"Notation is borrowed, and so
is its meaning" for how naming decisions are actually made here.

**Fixing one is always allowed.** Delete its entry in the same commit.

---

## `bots.yaml` `env:` — reaches nothing

**What it looks like:** per-bot environment configuration. `bots.yaml` accepts an `env:` block
under a bot, `cli/tlda.mjs:1596` reads it (`for (const [key, value] of Object.entries(bot.env || {}))`)
and puts every key into the environment of the `agent mint` process. Everything about it reads
as working, on both sides.

**What it does:** nothing, for a supervised bot. `agent-launch/harness/bot.mjs:13` rebuilds the
environment from scratch for the tmux launch, and its passthrough list is exactly two keys:

```js
function passthroughConfigEnv(env = {}) {
  return ['TLDA_CONFIG_DIR', 'TLDA_DAEMON_CONFIG_DIR']
```

**Every key from `bots.yaml` is dropped there.** The bot then reads `process.env`, finds nothing,
and correctly falls back to its defaults. Sender right, receiver right, transport rebuilds the
payload field by field and does not carry it — the same shape as `agent-route` and
`refusedRevision`.

**Why it is worth writing down rather than only fixing:** it is invisible to every check that
would normally find it. A grep for the key finds it on *both* sides and looks connected. The
config parses. The bot starts. Nothing errors. It is the `settings-controls.md` failure in a
YAML file instead of a settings panel.

**What it has already cost.** On 2026-08-17 01:47 `claude-fleet-reliability` observed that
`bots.yaml` declared `TLDA_DEV_BOT_LINKED_REMOTE_ENABLED: "true"` for `dev` while the running
process had no override and was defaulting to false. It reported the discrepancy, said it
invalidated its own earlier "no flooding risk" finding, and nobody closed it — because read as a
discrepancy it is unresolvable, and read as this defect it is obvious. The probe that flag
controls has never run. `TLDA_DEV_BOT_SERVER_IMPORTS_REPO` has never arrived either.

**And it makes a bot unsupervisable when its safety depends on config.** On 2026-08-18 `dev` was
handed to the supervisor with four checks held out in `bots.yaml`; it came up canonical, on one
start, with **all** of them running, and spawned a live agent within two minutes. It is back
hand-launched for that reason.

**The fix is a decision, not a patch.** Either the passthrough carries the block, or `bots.yaml`
stops accepting an `env:` key that does nothing. A fixed launch environment is a defensible
thing to want; a config file that silently discards half of itself is not.

**If you are here to edit "the allowlist": there are four of it.** `passthroughConfigEnv` is
copy-pasted once per harness, and one copy has already diverged —

```
agent-launch/harness/bot.mjs      ['TLDA_CONFIG_DIR', 'TLDA_DAEMON_CONFIG_DIR']
agent-launch/harness/claude.mjs   ['TLDA_CONFIG_DIR', 'TLDA_DAEMON_CONFIG_DIR']
agent-launch/harness/codex.mjs    ['TLDA_CONFIG_DIR', 'TLDA_DAEMON_CONFIG_DIR', 'CODEX_SESSIONS_DIR']
agent-launch/harness/goose.mjs    ['TLDA_CONFIG_DIR', 'TLDA_DAEMON_CONFIG_DIR']
```

Somebody needed `CODEX_SESSIONS_DIR` across the boundary and added it to the copy in front of
them. **An enumerated list in four places does not stay one list** — the same shape as
`loadOrCreateFleetId` existing separately in each bot repo. **A change to one of these is not a
change to the launch environment**; a key added to `bot.mjs` alone reaches a supervised bot and
not a claude seat.

**And `getManagedBots` accepts any key silently.** `shared/config.mjs:596` returns
`{ name, ...value }` — whatever the YAML held, unvalidated. A misspelled `scrpit:` or `envs:` is
accepted and does nothing, with no error and no log line. **The other half of the same file is
strict**: `getManagedBotEnvironments` throws on an unknown bot name. So `bots.yaml` validates the
environment list rigorously and the bot definitions not at all, which is the opposite of where
the silent failure hurts.

---

## `markAgentNotAlive` — `server/unified-server.mjs:559`

**What it does:** records that an agent stopped being reachable, drops it from the live set,
writes its runtime state as hibernating, and clears its transient presence state — the
"currently editing this file" markers in `server/lib/source-edit-activity.mjs`, and its
ephemeral state. **No content is discarded.** `activeEdits` is a map of who is mid-edit on
which file, read by `activeSourceEditors(project, file)`; the edits themselves are `Edit` /
`Write` tool calls that land on the filesystem and are not in it.

**Three things wrong with the name:**

**It is a negation where the system has words.** Runtime status is `awake`, `hibernating`,
`dead` — see [Identity and labeling](identity-and-labeling.md). "Not alive" names none of them;
it names the absence of the first.

**It is called for three different situations and flattens them.** `dead`, `wedged`, and
`unknown` all route through it (`:605-606`). **Unknown is not a state of the agent — it is a
state of our knowledge of the agent**, and the name cannot distinguish them. The `detail.unknown`
flag carries that distinction instead, which means the caller has to know to look.

**A better name would say which of the three it is.** Splitting the unknown case out is probably
the bigger half of the fix.

**The evidence that it is a bad name and not merely an ugly one:** Skip found it in an agent's
chat message, where that agent was reasoning about the function and had got its behaviour wrong.
**It was not leaking into a user surface — it failed on a reader who had the source open.** A
name only has one job and this is what failing at it looks like.

**And then it did it again, in this file.** The first version of this entry claimed the function
"discards that agent's unsent source edits", because `clearSourceEditsForAgent` reads that way
and nobody opened it. It clears presence markers. **Skip caught it with one sentence — "edits
happen on the file system" — which is the fact that makes the claim impossible.**

**So the entry documenting a misleading name was itself written from the misleading name.** That
is the whole argument for this file, demonstrated at its own expense: **a name in a call site is
not evidence about behaviour, and the cost of believing one is a false claim in a durable
document.**

---

## The server-sink comment — `src/logger.ts:58`

**Not a name, but the same class of defect and it belongs here:** a comment in a live path that
states the opposite of what the code does, sixty lines above the code that contradicts it.

**What it says:**

> Every `log()` call (regardless of console threshold) is queued and flushed to
> `~/.config/tlda/client.log` via the server.

**What `:122` says, in the function that actually enqueues:**

> Level gates BOTH the server sink AND the console (default threshold: warn). **Previously the
> sink captured every call regardless of level**, so a chatty debug/diagnostic namespace flooded
> `~/.config/tlda/client.log` … Now a namespace must be turned up.

**`:58` describes the behaviour `:122` says was removed.** It was true before that fix and was
not updated by it.

**What is actually true**, from `:162`, `:53` and `:29-31` rather than from either comment:

- `log.metric` calls `enqueue` **directly**, bypassing `shouldLog`, so it always reaches the
  file. Its own docstring says so.
- Every other logger goes through `shouldLog(ns, level)` against a default threshold of `warn`.
  `LEVEL_ORDER` puts `info` at 1 and `warn` at 2, so **`log.debug` and `log.info` both write
  nothing** without a URL parameter.
- So **what reaches `client.log` is decided per call function, not per level and not per
  namespace.** An `info`-level record in that file is a `metric` record.

**The cost, which is why this is worth writing down.** Two agents debugging the chat scroll path
on 2026-08-13 reasoned from `:58`, saw an `info`-level record in the log, and concluded the sink
takes everything at `info` and above. Both inputs were consistent with the comment and the
comment is false. One of them nearly skipped a namespace that does carry evidence; the other
put "the `chat-scroll` diagnostics are invisible in production telemetry" into
[Chat rendering](chat-rendering.md), which was too broad in the other direction. **Anyone
reasoning about what reaches `client.log` from the top of that file gets the wrong answer.**

**The fix is deleting one parenthetical at `:58`** — a comment edit in a live path, no behaviour
change. It has not been made because `logger.ts` was outside the scope of the work that found
this, and per this file's own preamble the knowledge is worth having now either way.

## `amendEventText` in `server/lib/fleet-store.mjs`

**It is not how an amend works, and calling it would produce the behaviour its name promises —
which is the opposite of what the live path does.** It runs `UPDATE events SET text = ?`, mutating
the original row in place. The live amend path is `unified-server.mjs` `type === 'amend'`, which
writes a **new** event carrying `metadata.amends = <original id>` and **never mutates the
original**, because the original is an accountability trail the client folds into a version
stepper.

Reading `amendEventText` to understand amend behaviour sent an agent to the wrong conclusion on
2026-08-13, in a report that reached Skip. Two implementations exist; one is live.

## `FLY_API_TOKEN`

**It does not set the token `flyctl` uses.** `flyctl` answers from the ambient login and ignores
the variable, so a wrong value, a garbage value and the empty string all authenticate — verified
here on 2026-08-13:

```
FLY_API_TOKEN=fm2_garbage… fly auth whoami   → davidahirshberg@gmail.com
FLY_API_TOKEN=""           fly auth whoami   → davidahirshberg@gmail.com
fly auth whoami --access-token fm2_garbage…  → You must be authenticated to view this.
```

**So a check written as `FLY_API_TOKEN=$candidate fly auth whoami` proves nothing about the
candidate** — it reports whoever is logged in. The discriminating form is
`fly auth whoami --access-token <tok>`, which rejects garbage. An agent establishing whether a
leaked credential was still live nearly reported a false positive from the first form and caught
it by adding garbage controls.
