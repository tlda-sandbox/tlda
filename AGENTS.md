# tlda contributor guidance

tlda is a collaborative document-reading and annotation system. It renders
versioned LaTeX, Markdown, Quarto, HTML, and PDF documents on a tldraw canvas,
keeps annotations anchored to source where the format permits, and gives people
and agents shared project, chat, search, history, and source-editing surfaces.

The app team owns this repository, classroom and publisher code included. A
class or content agent asks for the repair and goes on with the content.

- Deployments: [Deployment](docs/live-deploy.md).
- Architecture and synchronization: `docs/current-main-architecture.md` and
  `docs/the-sync-model.md`, checked against current code.
- Everything else: [docs/README.md](docs/README.md).

## One version, one location

- Nothing runs from a branch other than `main`, or from a second checkout.
- Branches are for work. Merge yours and delete it.
- Never save a copy. Change the file. Git has every earlier version.

**Each active book item is its own tlda project** with its own worktree and
branch (`_projects/<project>` on `tlda/<project>`). Edit it there. Editing the
same file in `<book-repo>` directly leaves the active project unaware of the
change: no build fires, and the author keeps reading the old page. Completing an
item (`PATCH /api/projects/:name/archive` with `{ archived: true, completeBook: true }`)
merges its branch into the book's `main` and removes its worktree. **Edit**
(`POST /api/projects/:name/edit`) brings it back. A project's worktree is the
`sourceDir` of its entry in `$HOME/.config/tlda/source-bindings.<env>.json`.

## Work on the requested behavior

- Make the smallest change that does what was asked. A symptom authorizes fixing
  the symptom, not building a new registry, control plane, or lifecycle next to it.
- Look for what already exists first. A half-working feature looks like a missing
  one, and then the job is to repair it.
- Read the complete current path before editing it. Comments and old tests
  describe earlier implementations.
- Don't bring in new defaults, routing, onboarding, layout, or visibility as a
  side effect.
- Prefer deleting an unnecessary path to adding validation, retries, caches, or
  compatibility around it. A feature removal includes its controls
  ([Settings controls](docs/settings-controls.md)).
- A fix that was asked for goes out. That covers the guarded push to `testing`
  and its restarts.
- Leave other people's work in a shared checkout alone, and stage exact paths.

## UI stillness

Nothing painted under a person's eyes or pointer moves unless they asked for it.

- Treat scrolling lists as a sheet of paper behind a fixed window: while
  scrolled up, growth above the window expands upward, growth below expands
  downward (including at the bottom of a tall row straddling the top edge), and
  arrivals or measurements never move what is painted on screen or fight active
  touch/momentum scrolling.
- Hold visual landmarks fixed across boot, loading, and status transitions (add
  or wrap status text in reserved space rather than shifting the logo or layout).
- Update mounted cards and views in place by stable identity instead of tearing
  them down to a `"loading..."` placeholder and jumping back; hold interactive
  list order while a person is interacting with it.
- Keep performance optimizations (caching, deferred writes, observer reads) in
  one consistent coordinate unit. See [UI stillness](docs/ui-stillness.md).

## When something that worked is broken

1. `git log -S` on a symbol in the failing path.
2. Check whether a repair exists on an unmerged branch.
3. When some cases work, find the boundary between those and the failing ones.

If a user says that something happens and your check doesn't show it, the user's
report is the fact to explain. One passing check proves nothing about a fault
that comes and goes.

## Try it where it's used

- Try a change in the real app, on a copy of a real project, and not in one that
  somebody has open: an agent working there can damage its tldraw store or its
  files. A CLI change gets tried with the real command.
- Don't build fixtures or stand-in pages. They exercise a path nobody is on.
- A check has to be able to fail for the defect it's looking for.
- In a shell pipeline, keep the exit status of the command you're testing.

## Failure messages

A failure message reports what the system already knows, with the evidence inline,
what produced it, and when. "Check this, run that, see the log" is the system
declining to say something it already has. Never report success for something
that didn't happen.

## Source and synchronization

- A project's synchronized source is the transitive dependency closure of its
  declared document roots. Don't add a second registry to approximate it.
- Browser edits and daemon-submitted checkout edits go through the same
  revision-checked source transaction. Don't silently overwrite a linked checkout.
- The server and the machine daemon deploy independently, so a field on their wire
  can't be removed at once: first the receiver tolerates its absence, then the
  sender stops sending it, and then the receiver's reader goes.
- A transport acknowledgment proves that a dispatcher accepted an envelope. To know
  that the work happened, require a response from the handler after the effect.

## Fleet state and communication

- **Awake** means a running process, **hibernating** means none, with the identity
  and session kept, and **dead** means retired on purpose. Death frees the name and
  stops delivery, and nothing else goes away
  ([Identity and labeling](docs/identity-and-labeling.md)).
- **Wake** starts a process for a hibernating agent, and only the daemon does that.
  **Notify** puts a notice in front of one that's running, and only the server does
  that. Don't add tmux or the daemon as a fallback for a failed notification
  ([Notifications and liveness](docs/notifications-and-liveness.md)).
- A message to a hibernating agent wakes it, so don't check for hibernation before
  you send (`docs/fleet-agents.md`).
- **Accepted** means that the server stored a message, **delivered** that the
  recipient was notified, and **read** that they fetched it.
- An address says who a message is for. A subscription decides who sees it in front
  of them. Don't put today's subscription into an old message's address.
- Check supervision with `launchctl print` on the explicit target and the matching
  process. `launchctl list` from an agent session can come back empty for a job
  that's loaded.
- Persistent community bots stay. Stop one only if it's running away, and bring it
  back once the cause is fixed.

## Configuration and deployment

- Files under `config/` are public examples. Use placeholders, and keep personal
  paths, credentials, private hostnames, and private project names out. The tldraw
  license key isn't private.
- An accepted push doesn't prove what the running app serves. `/api/build-info` and
  `/api/health` do.
- No unattended job may start a deploy: not a parked task, a retry loop, a timer, or
  a cron entry.
- Never give another person a URL with `name=` in it. It sets and keeps the opener's
  identity.
- Public documentation leaves out private incidents, internal tasks, and paths on
  our machines.

## Landing

Rebase your branch onto current `main` and fast-forward it. Never cherry-pick onto
`main`: it makes two shas for one change, and then nobody can tell what has landed.
Before you commit, read the exact diff, run `git diff --check` and the tests for
what you changed, and stage only that.
