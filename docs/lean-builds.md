# Checking a Lean companion

Use the same `lean_build` MCP tool from a local or authorized cloud session.
Save your work through the project's usual source workflow first. A build
uses the accepted source revision. Edits that exist only in a cloud working
directory are outside that revision.

1. Read the companion with `ref(project="paper", file="checks/Main.lean")`.
   Check that the text includes your edit and take the full revision from the response.
   If the header omits it, `lean_build(project="paper", file="checks/Main.lean")`
   returns the accepted `sourceRevision` in state `source` without starting a job.
   Read the file at that revision with `ref` to confirm the intended edit.
2. Request `lean_build(project="paper", file="checks/Main.lean", sourceRevision="<40 hexadecimal digits>")`.
   The linked machine queues the package build and returns a job ID.
3. Read the result with `lean_build(project="paper", job="<returned job ID>")`.
   The states are `queued`, `building`, `failed` and `accepted`. Repeating the
   same request while it is running returns the same job. Jobs live in the
   checkout daemon's memory and can be lost on restart.

An accepted result identifies the revision containing the returned
`.lean-check.json` and the number of endpoints. The ordinary paper build
then refreshes the reader. Check the displayed revision and the individual
declarations there. A successful build can include partial proofs.
If a file or dependency changes before submission, read the current source
and request a new build. An unconfirmed submission may still land.

## The Lean bot

A project listed under `leanBot` in `server.yaml` is built by that bot instead of a
linked checkout:

```yaml
leanBot:
  agent: fleet:lean-bot
  projects: [example-paper]
```

Asking is the same. The request is a message in the bot's inbox, so it is kept while
the bot is down, and the bot answers with a message to whoever asked. `job` is that
message's ID, and only whoever asked can follow it. Its state is what the bot last
said; when the bot has not been heard for two minutes, a check that had not ended shows
as `queued` with `waits_for: bot`. The bot lists a check for a day after it
ended. After that the state is `expired`; look for the bot's message. `file` may be a package's
`lakefile.toml` instead of a companion: that builds the package's default targets, saves
no record, and names the files with a `sorry` and every file that was not built. The
list of `sorry` files covers only what was built, and is all of those only if
`sorries_complete` is true. `accepted` then means that the package builds at that
revision, and nothing was added to it. An
agent or a person has to ask, not a bare operator
token, since somebody has to get the answer.

## Operator setup

Use one linked checkout for the project. Its daemon needs Python 3.11 or later,
Node, Git and the configured `qtm-lean` launcher with access to its build
machine. Set these in the daemon environment.

- `TLDA_LEAN_PROJECTS` lists exact project names separated by commas. An
  empty list disables builds. Enable only trusted projects whose accepted
  Lean code and dependencies may execute on the build machine.
- `TLDA_QTM_LEAN` is the absolute path of the launcher. It must accept
  `PROJECT LAKE_DIRECTORY --revision REVISION -- COMPANION` and write
  a check record beside the supplied compiler input.
- Before updating the build machine's copy of `lean-cache.py`, add
  `export TLDA_LEAN_SOURCES=github` to its `lake` wrapper. Without it, the
  updated launcher stops fetching package sources from GitHub there, and that
  machine is where new ones are uploaded from.
- Both the input check and launcher require `python3` version 3.11 or newer.
  If the login shell selects an older version, set `TLDA_LEAN_BIN` to the
  absolute directory containing the intended `python3`. Only Lean builds
  put this directory first on the search path.
- `TLDA_LEAN_LIBRARY` can name a clean Git checkout of a sibling Lake
  package. The package name must match the declared dependency. The current
  adapter supports a single standalone sibling with no further path dependencies.

The project must include `lakefile.toml`, `lean-toolchain` and
`lake-manifest.json` in its accepted inputs. The daemon stages only Lean
inputs, verifies them against the accepted Git blobs and checks them again
when the launcher returns. The ordinary source transaction compares the
expected revision before accepting a check record. The per-project queue
only covers requests made through this tool. Avoid direct launcher runs
against the same warm folder during a managed build.

The ordinary MCP route uses operator write permission. A hosted deployment
must explicitly grant `leanBuildProjects: [paper]` on a `documentRead: true`
binding with a dedicated credential. Shared tokens, inferred labels and
enrollment templates cannot request builds. A grant permits a build and its
generated check record for the named project. It grants no general file
editing or terminal access.

## Direct shared Lake cache

Put the installed managed `lake` wrapper on the workspace’s PATH ahead of
elan. It runs `scripts/lean-cache.py`, which needs Python 3.11 or later and
boto3 with botocore. It delegates to the absolute `TLDA_REAL_LAKE` executable
when set, or to the next real `lake` on PATH. Run `lake build` from the Lean
package directory with its pinned `lake-manifest.json` present.

Enable sharing by setting `TLDA_LEAN_CACHE_BUCKET` and the HTTPS R2 S3 endpoint
in `AWS_ENDPOINT_URL_S3`. Supply `R2_LEAN_KEY_ID` and `R2_LEAN_ACCESS_KEY` through the
workspace’s secret environment. The launcher supplies them to the storage SDK
and excludes them from Lake’s environment. The optional
`TLDA_LEAN_CACHE_PREFIX` defaults to `lake-v1`.

Standalone packages and path dependencies use the same default scope based on
the package name. Set `TLDA_LEAN_CACHE_SCOPE` to give a standalone root its own
scope. The runtime partition
uses the observed Lean and Lake versions, operating system, architecture and
libc. Set `TLDA_LEAN_CACHE_ABI` to the same value across workers only after
verifying their native toolchains and compiler options are compatible. Shared
Git dependencies use their package name and exact commit. The launcher checks
path dependency sources and configuration before and after each build to catch
changes during the run. Lake’s native input hashes keep unchanged module
mappings usable after an edit.

Lake uses its native cache mappings to decide which outputs match a build.
The launcher checks advertised bytes before compilation and uploads verified
digest objects before creating immutable mapping records for the successful
build. Explicit `lake build --no-build` runs can restore artifacts and leave
the shared cache untouched. A conflicting writer cannot replace an existing
mapping. Warm workspaces list for new mapping keys and reuse the immutable
metadata they already have.

Projects run by the same user on one machine can reuse dependency downloads
under the same `LAKE_CACHE_DIR`. The default is `tlda-lean` under
`XDG_CACHE_HOME` or `~/.cache`. Each project still reads its own R2 inventory.
For each listed dependency, the launcher checks the storage location, runtime,
package and Git revision or path input digest before reusing local bytes.
It verifies their size and SHA-256 against the inventory and installs
independent files in the project's Lake cache. Allow space for one extra
copy of each shared object per dependency scope in `.r2-dependency-objects`
alongside the project caches. Restore staging is released before Lake starts.

Each managed build holds a shared `flock` on a stable per-key lock file under
`.locks/<key>.lock` outside the per-key cache directory before creating or
stamping that directory. Stale per-key cache pruning is opt-in
(`TLDA_LEAN_CACHE_PRUNE=1`, tuned by `TLDA_LEAN_CACHE_MAX_AGE_DAYS`,
`TLDA_LEAN_CACHE_MAX_DIRS`, `TLDA_LEAN_CACHE_MAX_BYTES`, and
`TLDA_LEAN_CACHE_MIN_AGE_SECONDS`). On a shared build machine, deploy this
lock-taking `scripts/lean-cache.py` first and enable `TLDA_LEAN_CACHE_PRUNE=1`
only after older lockless wrapper jobs have finished.

A managed workspace, where `TLDA_LEAN_CACHE_REQUIRED=1`, never fetches package
sources from GitHub. Before Lake starts, the launcher places each missing Git
dependency at its pinned commit from `lake-sources-v1/` in the same bucket. Git
checks the contents against that commit. If the bucket lacks a package, the
command stops and names the package and commit. Git's network transports are
also turned off for every `lake` command there, so `lake update` cannot fetch a
new version; change pins on another machine. To add the packages that a project
pins, run `scripts/lean-sources.py lake-manifest.json` on a machine that may use
GitHub, with the bucket settings above. The script fetches without credentials,
so it accepts public packages only, and it never replaces a stored one. A managed
machine that may use GitHub sets `TLDA_LEAN_SOURCES=github` in its wrapper.

For a pinned Git dependency on `leanprover-community/mathlib4`, the launcher
uses Mathlib’s upstream cache and skips publishing its outputs to R2. Existing
R2 mappings still restore. Forks, local dependencies and the root package
continue to publish their own outputs.

Submitting an accepted Lean check to Tilda is a separate operation.

### First import in an authorized workspace

On AGY, the operator installs the
[Fleet Environment setup](cloud-fleet-workers.md#antigravity-fleet-launch)
in the approved project for the collaborator’s own account. On QTM, use the
existing Slurm route with the managed wrapper and private cache configuration
for the authorized Unix account. In either environment, the operator sets the
bucket and endpoint and supplies the R2 credentials through the workspace’s
secret environment. Grant access only to cache content the account may use.
Publishing also requires write access. Fleet enrollment and permission to
read a paper’s source are separate grants.

Start from the exact package revision, pinned toolchain and manifest, and
matching local path dependencies. For an accepted paper, use the preparation
command below. From the package directory, confirm that `command -v lake`
selects the managed wrapper. Restore the module you plan to import, then
run the file that imports it.

```sh
lake build --no-build +MyPackage.MyModule:olean && lake env lean MyFile.lean
```

The restore step supplies compiled modules. In a warm workspace with the
same inputs and compiled files in place, run `lake env lean MyFile.lean`
directly. Repeat the restore in a fresh workspace or after the target or its
inputs change. If the wrapper reports missing configuration, denied access,
or a missing source pack, the operator needs to resolve it. If Lake exits
with code 3, use the reported target to distinguish a genuine output miss
from an upstream Mathlib prerequisite. An authorized ordinary `lake build`
handles the upstream Mathlib cache, builds remaining misses, and publishes
eligible outputs.

## Prepare a paper’s Lake package in AGY

In an admitted AGY workspace, `tlda-fleet prepare-lean PROJECT FILE` prepares
the current accepted Lake package in a new private directory under the
workspace. `FILE` is the project-relative Lean companion path. The command
reports the accepted revision and the directory from which to run ordinary
Lake commands. It stops if a source batch reports a different revision.
When preparing to write a new proof, use an existing accepted companion in
the same package and put the new file in the prepared workspace.

For a paper with a standalone sibling Lake package, configure
`TLDA_LEAN_LIBRARY` to point to its clean local Git checkout. The package
name must match the paper’s manifest. Preparation reports the exact sibling
commit. For a specific commit, pass `--library NAME=GIT_DIR@COMMIT` with the
full commit in a clean checkout. The sibling is placed at the manifest’s
relative path in the new workspace.
