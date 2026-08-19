# Fly deployment

Deploying is a push to the deployment repository:

```bash
git push /Users/skip/work/deploy/testing HEAD:refs/heads/main
```

If a push needs to abort, wait for it to finish; killing the client does not stop the server-side deploy.

`/Users/skip/work/deploy/testing` deploys `fly.live.toml`, the Fly app
`tldraw-sync-skip` at `https://tlda-fly.cormorant-matrix.ts.net`.

`/Users/skip/work/deploy/stable` deploys `fly.stable.toml`, the Fly app
`tldraw-sync-skip-stable` at `https://tlda-fly-stable.cormorant-matrix.ts.net`.
`stable` only accepts a commit that `testing` has already deployed successfully.
The `testing` ref is the deployment record: the stable gate reads
`testing`'s `refs/heads/main`, requires the candidate commit to exist in that
repository, and requires it to be an ancestor of the `testing` ref. The
`testing/deploy-state/last-successful-sha` marker is written after Git accepts
the ref, so it is status, not the authority for promotion.

The deploy repositories reject pushes with:

- conflict markers in the pushed tree;
- server `.mjs` files that fail `node --check`.

After a successful push, verify:

```bash
curl -fsS https://tlda-fly.cormorant-matrix.ts.net/api/build-info
curl -fsS https://tlda-fly.cormorant-matrix.ts.net/api/health
fly status -c fly.live.toml
```

`/api/build-info` must report the pushed `gitSha`; `/api/health` must return
`ok` with `store: up`; Fly must show the machine as `started`.

The frozen release-candidate interval is defined in
[Frozen release candidate](release-candidate.md).

## The push runs hooks, and they are not in this repository

The deploy repositories carry their own server-side hooks. They live outside
git — `/Users/skip/work/deploy/<name>/hooks/` execs a shared script through a
symlink into `/Users/skip/work/deploy/_utils/`, so nothing in this tree records
them and a grep here finds nothing. Read them on the box.

**`pre-receive` runs the deploy.** It takes a lock in `deploy/locks/` before
doing anything, keyed on the Fly config — the app is what is raced on, so it is
what the key names. A second push while one is running is **refused**, with the
holder and its pid in the message, rather than racing it. A lock whose holder is
no longer alive is cleared and taken; that check is what tells an abandoned lock
from a held one, because deploys on this box do die mid-run. The checks in
"The deploy repositories reject pushes with" above are part of this hook.

**`post-receive` records the sha and then moves the daemon.** It writes
`deploy-state/last-successful-sha`, then fetches the deployed sha **from the
deploy repository** into `/Users/skip/worktrees/daemon-<name>`, resets that
checkout to it hard, rotates the daemon log if it is over its size, and
`launchctl kickstart -k`s the daemon job.

Three things about that are load-bearing:

- **It syncs the daemon to the deployed sha, not to `main`.** Those differ
  whenever what was pushed is not on `main`, and the daemon follows the server.
- **It is never fatal.** Every failure inside it prints and returns. A daemon
  that fails to update is a stale daemon; aborting the deploy over it would be
  worse.
- **It cannot move a daemon that has no checkout of its own.** With
  `/Users/skip/worktrees/daemon-<name>` absent, the hook prints `no checkout …
  skipping (daemon may be stale)` and that environment's daemon is never synced
  or restarted by a deploy.

**That is the state `stable` is in.** `com.tlda.fleet-daemon.stable` runs
`/Users/skip/work/tlda/bin/fleet-daemon.mjs` — the shared checkout, on whatever
branch the fleet left it — and `/Users/skip/worktrees/daemon-stable` does not
exist. Measured 2026-08-18 17:20 EDT: that process started Aug 14 23:38 and the
checkout was sitting on a feature branch. So everything the next section
describes is still true of `stable`, and automatic for `testing`.

**Nothing checks that the pushed tip is on `main`.** The hooks deploy and sync
whatever arrives. Running `main` and only `main` is currently convention held by
whoever pushes, not something the deploy path enforces.

## A daemon/server change has no atomic landing

A deploy ships the server. Whether it ships the daemons that talk to it depends
on the environment, and the two cases look identical from here.

Where the environment has its own daemon checkout, `post-receive` resets it to
the deployed sha and restarts it, so both halves land together and the window
below does not open. `testing` is that case.

Where it does not — `stable`, today — the daemon half arrives only when a daemon
restarts from the shared checkout, which happens on its own schedule, or not for
hours. So a change that spans both lands in two parts, in an order nobody
chooses, and there is a window in which one side has it and the other does not.

Both directions have shipped and both were reported as something else:

- A daemon running code older than the server, whose reading of a file was
  correct about a path that no longer ran.
- A daemon running code newer than the server, whose new gate waited 120s for a
  reply the server had no handler to send — turning a link that used to succeed
  into a timeout.

So when a change touches `daemon/` or `bin/fleet-daemon.mjs` as well as the
server, restarting the daemons for that environment is part of the deploy rather
than a follow-up. Otherwise the server has the new behaviour, the daemon never
invokes it, and the pair reads as working while being half-live.

For an environment with a daemon checkout that is now automatic, and nobody has
to remember it. For one without, it is still a step somebody performs by hand —
and **the hook says nothing loud when it skips**, so the difference between the
two is invisible from the push.

The check is the same shape as verifying `/api/build-info` reports the pushed
sha: **a deployed sha is not a loaded module.** Ask what each side is actually
running, not what was pushed.

## Rollback

To deploy a known-good sha directly:

```bash
git clone git@github.com:tlda-app/tlda.git /Users/skip/worktrees/live-rollback-<sha>
cd /Users/skip/worktrees/live-rollback-<sha>
git checkout <known-good-sha>
npm ci
node scripts/live-deploy.mjs --fly-config fly.live.toml
```
