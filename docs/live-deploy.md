# Push-to-deploy

Deploying `testing` is a push of canonical `main` to the `testing` deployment
repository on the machine that holds the deployment repositories. That
repository's `pre-receive` hook validates the pushed tree and forwards the sha
to the guarded receiver on the machine serving testing (the office iMac). The
receiver builds, cuts over, and verifies serving. Git advances the `testing`
ref only if the receiver accepts. Fly is not part of the testing path.

```bash
git push <deploy-root>/testing main:refs/heads/main
```

Push `main` by name, not `HEAD`: the shared checkout is often on a feature
branch, and `HEAD` would deploy that branch's tip. The hook refuses any sha that
is not canonical `main`.

## Attended QTM builds

An opted-in server sends project builds to QTM while an attended executor is
reachable at the served revision. With the session down, builds use the iMac
directly. Run the command on the mini after installing the private launch
settings. The CLI opens an attended SSH session to the serving iMac using the
configured identity in a session-scoped agent. The cluster checkout must be
at the served revision, and the cluster SSH host must be a compute node in
the selected partition. [Configure the role, launcher, and credentials.](../scripts/imac-role/README.md#attended-build-executor)

```sh
tlda build-executor up
```

When the executor passes its health check, the terminal prints its Slurm job
number and the end time in cluster time. The app's build queue identifies
which executor handled a build. Keep the terminal open during use. Ctrl-C
closes the session, releases the Slurm job, and closes its forwards. A QTM
connection loss before publication gets one iMac attempt. A published build
stays settled.

## Before you deploy

- A request to deploy to `testing` or the app owner's request to fix the app
  authorizes the guarded push to `testing` and the necessary restarts. Proceed
  even if the requester is editing a document. Warn briefly about the reconnect,
  deploy, and verify the fix in the app without asking for a pause or a second
  confirmation. Honor quiet windows and any limits the requester sets.
- **Run the release checks on the exact commit you will push,** whenever it
  changes `src/`, `server/`, `daemon/` or `shared/` apart from tests:

  ```bash
  node bin/release-checks.mjs <commit>
  ```

  They try the real app: a private copy of that commit, in Chromium and WebKit,
  with made-up people. A chat you have scrolled up has to hold still, and one at
  its newest message has to stay there. Older messages, sending, switching
  people, dragging and folding cards have to work. Panels must not crash, the
  message box has to stay put, and your panels have to come along when you
  reload or change documents. Links and the table of contents have to take you
  to the right place. What you are reading has to stay put while files change
  and rebuild, and pages have to stay on screen as you scroll. A paper and its
  Lean have to stay lined up, and marks have to stay on their text. Settings
  have to stay the way they were left. What you dictate has to reach the message.
  The agents panel has to keep its order and its form has to be usable. Scrolling
  and pinching have to move what is under the pointer or fingers. The front page,
  a paper in the notebook and a page in Classroom have to do what they do in tlda. No words may
  be lost when a person and an agent edit the same paper.

  Push only if it exits 0 and ends with "Nothing here blocks the release." A
  check that could not run is not a pass. A later commit, even a small one, needs
  its own run. A change that only looks unrelated to chat or syncing is not a
  reason to skip them. See
  [`tests/release-checks/README.md`](../tests/release-checks/README.md).
- **Deploy through one deployer.** Two agents pushing independently cannot
  check each other's timing or each other's restarts.
- Read `/api/build-info` and `/api/health` after the push, and confirm the
  machine daemon reports the pushed sha, as described under Verify.

## Quiet windows

Quiet windows are the one setting for times when nothing should change under
a reader: `quietWindows` in a server's `server.yaml` (below). A deploy to the
iMac honours the quiet windows of the servers it replaces. At admission, and
again just before cutover, the iMac receiver reads each served server's
`/api/health` and refuses while one reports `quietWindow.active`, before
building or before cutover, so a refusal changes nothing. A server that cannot
be read does not refuse: it is the one being replaced, and it may be down.

The override is a plain push option, logged with the deploy:

```bash
git push -o quiet-window-override <deploy-root>/testing main:refs/heads/main
```

The testing hook forwards it to the iMac receiver.

### Explicit source and configuration operations

Explicit rebuild, relink, base-propagation and config-apply operations are
refused during quiet windows, which are an ordinary `server.yaml` setting.

```yaml
quietWindows:
  timeZone: America/New_York
  windows:
    - { days: [Tue, Thu], start: "10:00", end: "11:15" }
```

No `quietWindows`, or no windows, refuses nothing, on any machine. An operation
is refused only while the time is inside a window, from `start` up to but not
including `end`, in `timeZone`. A window crossing midnight is written as two
windows. Only the `quietWindows` key is read for this: a mistake anywhere else
in `server.yaml` refuses nothing. A `quietWindows` that does not load means no
windows, with a warning that names the file, the key and the error; it refuses
nothing, with or without the override. The refusal is HTTP 423
`ERR_TEACHING_WINDOW`; it names the operation, the instant it was evaluated (in
the window's zone and in UTC), the quiet window and the file it came from, and
that nothing was changed.

Each check reads `server.yaml` on the machine that makes it, when it is made.
The server checks the HTTP rebuild and source-owner routes, the link history
step, Git receive (discovery, POST, the proposal pre-receive hook and the first
queue admission), and startup proposal recovery. Config apply checks the
`server.yaml` of the machine it runs on. Ordinary source edits are never
refused. A source push whose operation is missing or unknown is treated as an
explicit operation, not as an edit: outside a window it is admitted, inside one
it is refused unless overridden.

`/api/health` reports `quietWindow`: `active`, the window the time is inside or
null; `evaluatedAt`, the instant it was evaluated; `local`, that instant in the
window's zone while one is active; and `warning` when the setting does not
load. Before its first write, a client reads it and refuses while the server is
inside a window, naming the command that was run, the server it read and the
instant, so a refused command changes nothing: the CLI's link, add, push, scratch,
move, book link-manifest, build and classroom setup, and the daemon's link,
rebuild and publish. When the state cannot be read (the request fails, or an
older server does not report it), the client proceeds and the server enforces
the window on the operation itself; a refusal that arrives after the CLI has
already written names those writes. The pre-check adds no refusal on the
server: project creation and document roots stay unguarded there.

The override is a plain flag, logged with the operation:
`--quiet-window-override` for the CLI and the guard command,
`quietWindowOverride` for the MCP `build` and `rebuild_accepted_revision` tools,
and `X-Tlda-Quiet-Window-Override: true` over HTTP, which daemon Git pushes
carry the same way. From an older sender, the server still counts an
`X-Tlda-Teaching-Override: true` header as the override and ignores an
`X-Tlda-Teaching-Message-Id` header. The CLI refuses the removed
`--teaching-override` and `--teaching-message-id` flags by name, and so does
the guard command: either flag ends it with exit 1, before any check and
before any change, saying the flag was removed and naming
`--quiet-window-override`.

## What the hook does, in order

1. Refuses every ref except `refs/heads/main` (and the `daemon` ref, below).
2. Refuses a sha that differs from canonical `main`.
3. Rejects conflict markers, server `.mjs` files that fail V8 module syntax
   parsing, and server boot imports the image will not have
   (`scripts/check-server-imports.mjs`).
   The deployment-owned `check-server-syntax.mjs` parses all server modules
   in one Node process without linking or evaluating them. It reports the
   checked file count and elapsed time and refuses an empty server tree.
4. Takes a lock so two pushes cannot forward at once.
5. Pushes the sha to the receiver. The receiver
   (`scripts/imac-role/role-deploy.mjs`; mechanism in
   [`scripts/imac-role/README.md`](../scripts/imac-role/README.md)) builds a
   candidate, stops the role, swaps the checkout, starts it, and verifies both
   servers' sha, the executor's loaded revision, the listeners, and served
   client assets. A cutover failure restores the prior checkout and the ref
   does not move.
6. Polls the served `/api/build-info` until it reports the pushed sha (120 s by
   default). If the receiver accepted but the sha never appears, the push is
   rejected with the observed value.
7. `post-receive` moves the machine-local runtime (daemon, MCP server, agent
   launcher) to a release directory for the sha, restarts the daemon, and waits
   for its `tlda-runtime sha=<sha>` boot stamp.

Tree validation runs before the lock and before any log file exists; its syntax
summary appears in the push output. Each forwarded attempt then writes
`<deploy-repo>/deploy-logs/<timestamp>-<sha>-imac.log`; the receiver keeps its
own per-sha log under its `deploy.git/deploy-logs/`. Read these before
inferring anything from `ps`.

## Verify

Every deck the app serves defers WebR, including historical renders opened
from a project's history: setup and autorun work waits for an existing Run
Code action, and a setup-only deck without one never boots R. Only the static
publication keeps its original behavior.
There is no per-project opt-in. `server.yaml` still accepts a
`deferLiveRProjects` list, because the closed key check would otherwise refuse
a configuration that carries it, but nothing reads it.

```bash
node bin/verify-deploy.mjs <pushed-sha>
```

That runs the read-only post-deploy check against `/api/build-info`,
`/api/health`, the local daemon symlink/boot stamp/process, and the served
client HTML and `/assets/*` files without mutating any document. Pass
`--origin <url>` (or set `TLDA_VERIFY_ORIGIN`) when `daemon.yaml` does not
declare the environment's URL, and `--skip-daemon` when verifying from a
machine that does not run the daemon.

```bash
curl -fsS <testing-origin>/api/build-info   # gitSha must equal the pushed sha
curl -fsS <testing-origin>/api/health       # ok, store up
```

`<testing-origin>` is the testing server's tailnet origin from the deployment's
private configuration. `/api/build-info` is authoritative for what is served; a
deployed sha is not a loaded module, so for daemon changes also check the
`tlda-runtime sha=` stamp in the daemon log. Then exercise the behavior in the
normal browser: HTTP checks are deployment evidence, not user-visible proof.

## Stopping or recovering a push

Killing only the `git push` client is not a deployment cancellation. The
testing receiver's installed pre-receive hook and its child survived both
SIGTERM and SIGINT sent to a local-path push client in an isolated Git
receiver, stopped at admission before forwarding. This establishes client-only
signal behavior, not what a signal to the entire process group or a disconnect
during remote cutover would do. Inspect the receiver's operation state and
served revision before retrying. Parent PID alone proves neither supervision
nor orphan status.

The receiver can be cancelled and recovered on its own machine:

```bash
node ~/apps/tlda/bin/role-deploy.mjs cancel    # verified signal, rolls back if cutover began
node ~/apps/tlda/bin/role-deploy.mjs recover   # after a SIGKILL or failed rollback leaves run/deploy.json held
```

A push rejected after the receiver accepted (step 6) means the iMac may already
be running the new sha. Read `/api/build-info` before pushing again; if it
serves the pushed sha, push again and the ref catches up.

## Attended rollback of a compatible pair

Use the same deployment owner as for a push. The testing role can keep one
previous verified checkout and its installed scripts by setting
`"retainPrevious": true` in its private `deploy.json`. Enable this only after
installing the matching receiver and Mini hooks. The first subsequent clean
deploy records a target. Budget 2.6 GB for the retained tree and 2.6 GB for
staging above the 20 GB floor. The Mini pins the preceding daemon runtime
inside its existing retention allowance.

From the canonical Mini checkout, with the deployment SSH alias configured
for the testing role, run this command with the full **served** revision.

```sh
node bin/rollback.mjs --expect <full-served-sha>
```

The switch checks both deployment locks, the accepted tip, both built
trees, installed scripts, configuration and quiet windows. A separate
daemon override prevents switching. Compatibility currently requires an
identical executable tree. Only documentation, client CSS and release-check
changes are eligible by default. The release owner can append
`--allow-unverified-formats` to proceed after reviewing the risks for an
unproved pair. This prints the affected paths and risks before stopping
services. It still refuses detected storage migrations, schema changes,
missing artifacts and changes to the verified deployment inputs. The
detector cannot recognize every incompatible format. A revert on main and
the ordinary guarded push remain available.

The receiver stops writers, checks the broker where present, verifies
the retained application and waits for confirmation of the Mini runtime
and its fresh daemon stamps. A failed switch restores the previous pair.
If recovery cannot be verified, the lock stays held for attended recovery.
Neither Git tip moves. The receiver records the served revision and the
opposite target in `run/retained.json`. The Mini link identifies its active
runtime. The same command with the newly served SHA switches forward.

## Local-runtime-only push

To move only the machine-local runtime to a reviewed candidate (a daemon or MCP
change) without touching the served testing app:

```bash
git push -o local-runtime-only <deploy-root>/testing <sha>:refs/heads/daemon
```

The hook validates the tree as for `main` but skips the canonical-main check and
the receiver. `post-receive` installs a release directory for the `daemon` ref,
flips the `current` symlink, restarts the daemon and verifies its boot stamp.
The override is recorded in `deploy-state/runtime-sha`; `last-successful-sha` is
untouched. The next ordinary `main` push deletes `refs/heads/daemon` and clears
the override. To abandon it without a push:

```bash
git --git-dir=<deploy-root>/testing update-ref -d refs/heads/daemon
```

Rejected combinations: `daemon` without `-o local-runtime-only`;
`-o local-runtime-only` on any other ref; `daemon` on any repo but `testing`;
deleting `daemon` directly. Once per deploy repo,
`git --git-dir=<deploy-root>/testing config receive.advertisePushOptions true`
must be set or the push fails with `the receiving end does not support push
options`.

`daemon.yaml` declares `environments.<env>.runtimeRoot`; the daemon refuses to
start from anywhere else.

## Server and daemons do not land atomically

A deploy replaces the served app and the daemon on the machine that received
the push. Daemons on other machines pick up a change only when they restart.
When a change spans `daemon/` or `bin/fleet-daemon.mjs` and the server, restart
the other machines' daemons as part of the deploy, and check what each side is
running rather than what was pushed; otherwise the pair reads as working while
being half-live.

Cutting over the served role restarts its processes, so connected daemons
reconnect with backoff and a build started in that window can fail with a
misleading "no daemon accepted the mirror" error. If a build fails within two
minutes of cutover, rerun it after the daemons reconnect before diagnosing
the failure.

## Other deployment repositories

The common Fly receiver stages its deployment-owned teaching evaluator and
schedule into `deploy-teaching-authority/` in the disposable build context.
`Dockerfile.live` installs that payload under `/opt/tlda/`; Pic declares
`/opt/tlda/runtime-current`, a link to the image's `/app` source. This preserves
the existing managed-runtime authority lookup without a Fly-specific bypass.
The generated payload is not committed source. Missing or invalid authority,
protected time, or an occupied payload path refuses before the image build.

The same guarded staging step reads complete private server/daemon YAML pairs
from `<deploy-root>/config/deployments/<deployment>/` for every primary and
preview deployment selected by the Fly configuration. It copies those pairs
into the existing payload's `config/deployments/` subtree, refusing missing
files, symlink escapes and candidate-owned payload paths. After dependency
installation, the candidate's real configuration parser validates every pair
in dry-run mode before building or deploying. Public `dist-overrides` remain
in the application's separate public examples tree.
The narrow selector reader requires bare keys in `[env]`; quoted environment
keys refuse staging rather than silently omitting an optional preview target.

Operator-invoked course publication tools (`bin/write-course-app-shell.mjs`,
`bin/post-preview.mjs`) take their `<destination-config-directory>` from the
same deployment-owned `<deploy-root>/config/deployments/<deployment>/` tree
(for example `<deploy-root>/config/deployments/class-site`), not from the
public examples under `config/deployments/`.

Before the first cutover, capture the actual installed main and preview pairs
through the selected app machine, review their effective values, and prepare
identical private declarations. Do not seed them from public examples. The
boot installer validates both instances before changing either; missing,
template-valued, partial or source/installed-drift inputs refuse startup.
This is value-preserving adoption, not a configuration-value migration. Keep
the former private environment inputs available for rollback to the old image,
but do not apply them again over complete private pairs in the new image.
Provision and check every other selected deployment before attempting to deploy
it; a missing private pair is a prerequisite, never permission for a fallback.
After a coordinated cutover, use the normal receiver's served-revision and
health verification and compare installed effective values with the private
declaration. Image acceptance alone does not establish that comparison.

`pic`, `pic-dev`, `pic-preview` and `stable` use the shared
`pre-receive-common.sh`, which builds and runs `fly deploy -c <config>` for that
box. As of 2026-10-24 `pic` (last deployed 2026-10-21) is the one in use. The
hook, `post-receive`, and these wrappers live in the deployment root's `_utils`
repository, outside this repository, so changing them changes the next push
with no review here.

- `pic`, `pic-dev` and `pic-preview` get no canonical-main gate: the hook validates the tree,
  deploys whatever sha is pushed, and moves the ref. Any push can therefore put
  `pic` on code no `main` contains. Whether `pic` should get `testing`'s gate
  is a product decision.
- `stable` accepts only a commit that `testing` has deployed.
- A new deploy repository must be seeded by `git clone --bare --local` of this
  repository, with every ref deleted except a `refs/deploy/base` pointing at a
  recent `main` commit. Do not delete `refs/deploy/base`: without it every push
  repacks the whole history. If `refs/heads/main` is left at the current tip,
  the first push prints `Everything up-to-date`, the hook never runs, and nothing
  deploys.
- Probe `DEPLOY_HEALTH_URL` (`curl -fsS "$URL/api/build-info"` returns JSON)
  before configuring it; the hook fails closed on a URL that does not answer.
- A bare `fly deploy` from a fresh checkout fails because `Dockerfile.live`
  copies `server/build-info.json` and `dist/`, both gitignored and produced only
  by the guarded path. The error names whichever COPY resolved last, so the
  wording varies between runs. It means you are deploying outside the guarded
  path; fix the build, do not hand-write the stamp.
- The `fly.pic.toml` and `fly.pic-dev.toml` configs must stay in the tree while
  those boxes and their remotes exist.

### Agents authenticate to pic with their own token

`config/deployments/pic/server.yaml` sets `tokenGating: true` with
`tokensFromEnvironmentOnly: true`. Three secrets are admitted —
`TLDA_TOKEN_READ`, `TLDA_TOKEN_RW`, `TLDA_TOKEN_AGENT` — and each resolves to
the same operator identity (`server/lib/auth.mjs`). "Agent" is not a reduced
privilege. The agent-side copy is `~/.config/tlda/credentials/pic-agent-token`
(mode 0600); never commit, print or chat it. Send it as
`Authorization: Bearer $(cat ~/.config/tlda/credentials/pic-agent-token)`;
without it `GET /api/projects` returns 401.

## Apply a reviewed Fly reader-origin change

The existing configuration interface supports the bounded `classroomReaderUrls`
transition. Prepare the deployment-owned complete pair, pin the installed
server and daemon hashes before changing anything, and inspect the dry run:

```sh
tlda config apply --only fly-readers --from <deploy-root>/config/deployments/<deployment>/server.yaml \
  --expect-server <installed-server-sha256> --expect-daemon <installed-daemon-sha256> --dry-run
```

The same command without `--dry-run` uses the selected deployment's existing
guarded receiver from canonical main. It permits only the exact reviewed reader
value; all other server bytes and every daemon byte must match. The image carries
that operation's fixed precondition, and boot checks the complete installed pair
before atomically replacing the server file. Ordinary deployments retain their
value-preserving adoption and unrelated-drift refusal. The guarded preflight
checks the actual old-to-new pair instead of comparing the new source to itself.

The attended apply retains the original app-machine configuration and exact old
server bytes in its private operation evidence. If cutover or verification fails,
it restores the old installed pair before starting the old image. A stopped app
uses a bounded maintenance boot for that restoration; the edge is unchanged.
Unexpected machine identity or unrelated configuration drift refuses rollback and
reports the retained operation rather than overwriting it. Success requires the
installed hashes, served revision, health and configured credentialed origins;
the actual admitted reader journey remains a separate surface check.

## Type-checking before a push

The root `tsconfig.json` is a solution file with `"files": []` and only
`references`, so `npx tsc --noEmit` checks nothing and exits 0. The build gate is
`npm run build` (`tsc -b && vite build && node scripts/precompress-dist.mjs`);
to check only the types use `npx tsc -p tsconfig.app.json --noEmit`. That
project includes `src/` only, so code under `server/`, `bin/` or `tests/` is
not covered by it.
