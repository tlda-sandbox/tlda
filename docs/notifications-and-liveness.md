# Notifications and liveness

This is the system design document for how a message reaches an agent, and for
what happens when it does not.

It did not exist. That is why the two rules it contains were stranded in
[Fleet agent guide](fleet-agents.md) — a document about how to behave in the
system, not how the system is built — and why every agent that needed the design
reconstructed it from the code instead. The code contradicts it.

The fleet agent guide describes how to behave in the community. It should use the
right words, but it is not the design document for the system.

So `fleet-agents.md` keeps its job and gets its vocabulary corrected against this
document. It does not absorb this one.

Where something is open, this document says so rather than inventing the answer.

## The two words, and they are not the same word

| word | means |
|---|---|
| **wake** | The agent has **no running process on this machine**. Something starts a process for them to live in. |
| **notify** | A notice is put in front of an agent that **already has a process**. |

**An agent with a process cannot be woken. It can only be notified.** An agent
without one cannot be notified — there is nothing to notify.

This is not a fine distinction. Collapsing the two is what produced the line in
`fleet-agents.md:18` — *"A 📬 wake is only a preview"* — which calls a
notification a wake in the guide every agent is pointed at, and so teaches the
confusion at the exact place shared vocabulary is set.

The mail words from `AGENTS.md` are unchanged and still govern what each surface
may claim: **accepted** (the server has it), **delivered** (the recipient was
notified), **read** (the recipient fetched it). Nothing here entitles a surface
to a stronger word than it earned.

## Notification: one path, and there is no second one

Notifications always go from the server directly to the agent's MCP. What the MCP
does with them depends on what the harness affords.

```
server ──notification──▶ agent's MCP ──channel──▶ agent
```

The notification travels over the fleet broker
([The fleet message broker](messaging-broker.md)): the server publishes it to
the agent's own notification consumer, where it waits until the agent's MCP
takes it, surfaces it, and acknowledges it.

**The server notifies the MCP directly. The MCP surfaces it by whatever the
harness affords, and that surfacing is called the channel** — the Claude harness
channel mechanism and a tmux `send-keys` into the agent's pane are the same thing
at this layer, differing only in affordance.

**The daemon is not in this path.** The rule:

> **The daemon delivers no notifications. Ever.**

## Liveness: what the daemon is for

The daemon owns machine-local process state — it is the thing that knows what
processes exist on its machine — and it has **two** jobs:

| condition | daemon action |
|---|---|
| No process | **Make one** — this is a wake. |
| Process exists but is not responding | **Turn it off and on again** — hibernate, then wake. |

Both are machine-local liveness. Neither is delivery.

### A wake carries no mail, because login is where mail is handed over

An earlier design made the wake atomic with its mail: the daemon would start the
agent and hand it its messages in one action. The design is now simpler. The
daemon only starts the process. The agent then logs in, and the server hands over
its notifications.

So the sequence after a wake is:

1. Daemon starts the process. It says nothing about messages.
2. The agent comes up. Its MCP logs in on its own as it starts: the launch
   put the agent's identity in its environment. Nothing is typed into it, and
   a resumed Claude is given no prompt.
3. **The server** hands over the notifications: they wait on the broker for
   the agent's consumer, which a Claude's MCP binds once Claude has listed the
   MCP's tools, showing each notice again until Claude's session file records
   it or the agent calls a tool
   (`mcp-server/fleet-tools.mjs` `noteClientListedTools`,
   `mcp-server/lib/broker-inbox.mjs`; see [the message broker](messaging-broker.md)).
   That notice is what starts a woken Claude's first turn.

The earlier design's rule, that an agent which is not being woken is never told it
has messages by the daemon, now holds by construction: **the daemon never
mentions messages at all.** There is exactly one place a notification can be lost
rather than two.

## The back-off: the server reports a symptom, the daemon decides the remedy

When the notification is not acknowledged in time, the server does **not** try
another way to deliver it. It tells that agent's daemon that something is wrong
on that daemon's machine, and the daemon looks into it. The daemon is not a
sideband or a back-off route for messages.

The daemon's business is to know what processes there are, so the server only says
what response it got.

**The server reports what it observed. It never selects a remedy, and it never
switches on anything.** The three symptoms:

- the socket is closed;
- the MCP ack failed;
- the MCP acked and then nothing ever came back.

The daemon receives the symptom and decides what to do about it, from the two
jobs above. It does not deliver the notification.

Over the broker these are read off the agent's notification consumer right after
the server publishes to it:

| symptom | what the consumer shows |
|---|---|
| `no-channel` | nobody is pulling: no process, no MCP, or an MCP that has not bound (the socket-closed case) |
| `channel-silent` | a notice was taken and not acknowledged within the ack wait, and has been delivered again (the MCP-acted-and-nothing-came-back case) |

An MCP that could not surface a notice hands it back itself, and it is delivered
again: that is the ack-failed case, and it surfaces as `channel-silent` if it
keeps happening.

### Every daemon action is idempotent, so the server need remember nothing

Process gone → create one. Process there → no-op. Hibernate-and-wake loses
nothing; it is a blip in a running process, and the session survives it.

**Because repeating a daemon action is safe, the server does not have to track
whether it already reported this problem.** It reports when it sees fit and the
daemon converges. Nothing in this path needs a flag that must be set exactly
once.

### The timeout is configuration, not code

The server reports problems to the daemon when it sees fit. It does not decide what
to do from status it gets from the daemon. The only thing it needs is a timeout,
and that belongs in a configuration file, not in the code.

The rule is one line: **no ack within *x* → the notice is delivered again, and
the server reports `channel-silent` to that agent's daemon on its next notice.**

*x* is `broker.ackWait`, a **server setting**, and server settings live in `server.yaml` —
`config/deployments/<env>/server.yaml` in the repository, installed to
`~/.config/tlda/server.yaml`. It is not a constant in a source file and not an
environment variable. The precedent for that placement is in the same file's own
comments: those values *"were fly.\*.toml [env] variables until an unset one
presented as a missing feature instead of an error."* (The move into files was
2026-07-31, `621f14364`.)

It has no default: a deployment states it.

## Two paths are visible from inside an agent, and that is worth keeping

A notification that came through the channel arrives wrapped:

```
<channel source="tlda" event_type="notification" from="">
📬 Check your inbox()...
</channel>
```

A notification delivered by tmux `send-keys` arrives as **bare text in the input
position** — untagged, as though it had been typed at the agent.

So any agent can tell which path a notification took, with no instrumentation and
no logging: it is sitting in its own context window. Under this design the second
form should never occur, which makes it a direct detector for the rule being
violated.

**Do not make the two forms look alike.** It should be clear that a message was
irregular and came by a different mechanism.

So an out-of-band delivery gets a **loud marker saying it arrived by the wrong
mechanism**. The tell today is an *absence* — no tag — and an absence is easy to
miss and impossible to search for. A marker works for an agent that has never
heard of the tag convention.

## What this design rules out

The negative space is the point of the epicycle constraint, so it is stated
plainly:

- **No second delivery route.** The daemon is not a sideband, a fallback, or a
  back-off channel for notifications. A failed notification is never retried by
  another mechanism.
- **No server-side model of daemon state.** The server does not track what
  processes exist, does not decide what should be restarted, and does not switch
  anything on. It reports what its socket did. This is the existing boundary in
  [Current architecture](current-main-architecture.md), applied here.
- **No remedy selection by the server.** What it saw is the entire message.
- **No wake that carries mail, and no mail that arrives without a wake.** The
  daemon does not speak about messages.
- **No timeout in code.**
- **No local fallback when a daemon route is missing.** Already a core rule
  (`fleet-agents.md:108`) and unchanged: a missing route fails explicitly.

## Synchronization races are not defects

An awake agent that polls `inbox()` will sometimes read a message before its
notice lands, and then the notice arrives with nothing behind it. That is a
synchronization race, not a bug: nothing here can serialize the two operations.

Do not build serialization for this, and do not read a stale-looking `📬` as
evidence of a delivery defect on its own. What makes it worse is the thing this
design removes: a backup mechanism, especially when a server or a machine is
overloaded.

The second delivery path makes the race both more frequent and more confusing: a
late back-off delivery arrives after the channel already worked and the agent
already read the message, so the duplicate is inevitable rather than mysterious.
Load makes the ack late more often, which fires the back-off more often. Removing
the path removes the class.

## What the broker settled

Three defects of the WebSocket notification path are gone with it, because the
broker has no state for them to live in:

- **Only an MCP is a reader.** The server used to treat any open `/ws/fleet`
  socket for an agent as its MCP and wait out a deadline for an acknowledgement
  that a bot holding such a socket had no code to send. A reader is now whatever
  pulls from the agent's notification consumer, which only the MCP does; a bot's
  socket is not one.
- **A reader does not depend on a login.** An MCP whose login frame was lost
  held an open socket the server could not attribute, and was reported
  `no-channel` while it sat there. The MCP now binds its consumer by agent id;
  there is no login on this path to lose.
- **Liveness is the connection's, both ways.** The MCP's socket heartbeat was
  one-sided, so a dead connection could look alive forever to an idle agent.
  The broker client pings and reconnects on its own, and a consumer with no
  pulling reader is `no-channel` the moment the connection is gone.

What did not change: a live process whose MCP is not reading is still reported
`no-channel`, and the daemon's remedy for that is still `ensure-process`, which
no-ops on a live process (open point 7). The daemon still counts consecutive
no-op remedies per agent and from the second one emits `channel-unreachable`,
which the server relays as a broadcast and a control-plane trace.

## What is not settled

These are open, and they are the project owner's to settle rather than an
implementer's to infer.

1. **Whether the ack wait should differ by harness kind.** Today it is one value,
   `broker.ackWait`.
2. **Whether the server re-reports** the same symptom for the same agent on a
   later notice, and if so how often. Today it reports on every notice that
   finds the symptom. Idempotence on the daemon side makes repetition safe; it
   does not say whether repeating is wanted.
3. **What the loud marker on an out-of-band delivery looks like**, and whether
   anything is still permitted to deliver out of band at all while the path is
   being removed.
4. **What the server does when it has no daemon to report to** for an agent. The
   standing rule is that a missing route fails explicitly and authorizes no local
   fallback; what the server records at that moment is not stated.

5. **`chat` refuses a routeless recipient and `delegate` accepts one.** Measured
   on `0f1b08653`, two probes minutes apart against the same seat — a fixture
   with `dead: true` and no process:

   ```
   chat      → refused, loudly:  "No recipients matched: fleet:00000000"
                trace: chat.ingress/received, then nothing

   delegate  → accepted, silently: a task was created
                trace: delegate.ingress/received
                       broadcast.fleet-event/queued
                       fleet-store delegate.insert/stored
                       ← ends here. No wake.request. No notification.symptom.
   ```

   So a task now exists for a seat that has no process and no route: **accepted
   mail that can never become delivered**, which is what `AGENTS.md` §"A mailbox
   is not proof of reachability" rules against. Which of the two behaviours is
   right is the unsettled part — refusing loudly and queueing for a seat that may
   return are both defensible, and they are not both defensible at once for two
   verbs that do the same thing.

   **Since established, by the control that was missing: `delegate` does notify a
   live recipient.** A delegation to an awake agent holding an MCP socket arrived
   as a **tagged** `channel-notification`, unprompted — the recipient confirmed it
   had not called `inbox()` for forty-five minutes, so it was delivery and not a
   row it happened to read, and the tag places it on the channel rather than the
   send-keys path. **So the asymmetry is gated on the recipient being unreachable,
   not a verb that never notifies.** What that control does *not* establish is the
   hop before the tag: whether the server reached that MCP directly or something
   relayed it.

6. **A reserved shell that never logged in can end up `dead`; status readers must
   use the runtime projection, not stored status metadata.** Observed on that
   same fixture:

   ```
   dead: true                          runtime_status: dead
   metadata.shell: true
   ```

   and the roster answering *"resolves to fleet:00000000 but has no live roster
   row — known to the store, absent from the registry."* A surface reading the
   runtime projection reports dead; stored metadata is not a current status
   source.

   **What set `dead` is unknown.** The liveness trace gives only
   `reason: "agent-marked-dead"` — the projection reading a flag already set,
   never the transition. Hibernating a never-logged-in shell is a *suspect* and
   has not been shown to be the cause; establishing it needs the transition, not
   the projection. Recorded as an open question rather than a mechanism because
   §"DEATH IS A FLAG IN THE DATABASE" makes the difference between those two
   consequential: if something infers this, that is the defect, and if somebody
   set it explicitly, there is nothing here to fix.

   Related and separately worth fixing: of the two returns in `requestWake` that
   precede publishing the notification, the reserved-shell one appends a
   control-plane trace and **the `dead` one appends nothing at all**. The most
   consequential branch is the silent one, so an investigation finds no record of
   the decision that stopped the notification.

7. **What the daemon should do about `no-channel` when the process is alive.**
   Today: `ensure-process`, which no-ops. §"Liveness" gives the daemon a second
   job for exactly this shape — *process exists but is not responding* →
   hibernate and wake — and `no-channel` on a live session is that shape observed
   from the server's side. It is not mapped there, deliberately: the comment on
   `NOTIFICATION_SYMPTOM_ACTION` reasons that a restart destroys the live tmux
   session and the turn in it, and that reasoning was written about
   `channel-silent`. Whether it also governs `no-channel` — where the MCP is not
   slow but structurally absent from the server's view — has not been decided by
   anyone. The two candidates are `suggest-restart` (a message into the live
   session, which is what a human does today and what recovered it) and leaving
   it alone. **This is a behaviour question, so it is recorded rather than
   guessed.**
