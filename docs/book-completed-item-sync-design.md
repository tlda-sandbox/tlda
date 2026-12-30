# Completed Book Item Auto-Follow-`main` Design

Status: **design proposal, awaiting approval.** No automatic sync behavior is
enabled by this document. Live course repositories and active projects are
untouched.

## 1. Problem and Goal

In the per-item Quarto book workflow, each active chapter, homework, or exam is
edited in its own Git worktree (`<course>/_projects/<item>` on branch
`tlda/<item>`). Completing an item (`tlda book complete <item>`) verifies that
the item's accepted revision is merged into course `main`, marks the project
`archived: true` with a `completedBook` record, unbinds its daemon watcher, and
removes the worktree and branch while keeping its rendered output and accepted
source readable in the book.

Meanwhile, the primary book checkout (`<course>`) stands on `main` and settles
course-level changes directly from `main`. After an item is completed, however,
its server-side accepted revision (`refs/tlda/source/<item>`), its retained
rendered page (`output/`), its `completedBook.revision` pointer, and the
metadata served by `readLinkedBookRenderMetadata` stay pinned at the commit
where completion happened.

When course `main` later advances with:

- a direct edit to a completed item's source document or referenced data/assets,
- a shared include, stylesheet, macro file, or extension update (`shared/`,
  `_extensions/`, `bin/`), or
- a `_quarto.yml` manifest change (such as reordering chapters or adding a new
  chapter ahead of a completed chapter),

the completed item's served page and book metadata go stale until an operator
manually runs `tlda book edit <item>` and `tlda book complete <item>`.

**Goal:** Automatically keep completed book items synchronized with course
`main` without recreating editing worktrees, without introducing a parallel
source registry or journal, without interfering with active items or interactive
book RPCs, and with full rollback safety on build or race failures.

## 2. Existing Architecture Anchors

This design builds strictly on existing server and daemon boundaries:

- **Primary book on `main`:** `isPrimaryBookCheckout` in
  `daemon/git-project-sync.mjs` keeps the primary Quarto book checkout on
  `refs/heads/main`, so every settled course edit advances `refs/heads/main` and
  publishes a new primary-book revision carrying `Tlda-Source-Commit: <mainSha>`.
- **Completed item record:** `PATCH /api/projects/:name/archive` with
  `{ archived: true, completeBook: true }` (`server/routes/projects.mjs`) writes
  `completedBook = { book, branch, revision, courseBindingId, id }` into
  `project.json`.
- **Continuity audit on reopen:** `editCompletedBookItem`
  (`daemon/completed-book-item.mjs`) recreates `_projects/<item>` at
  `completedBook.revision`, runs `auditServerSourceHead` / `formedFromHead`
  against the item's accepted server revision, links the checkout, and then
  fast-forwards or merges `main` via `updateReopenedItem`.
- **Closure-only revisions:** `daemon/git-project-sync.mjs` constructs filtered
  revisions carrying `Tlda-Source-Commit` (full checkout commit on `main` or the
  item branch), `Tlda-Build-Tree` (closure-only build tree), and
  `Tlda-Source-Operation` (such as `base-propagation`), submitted through the
  standard revision-checked proposal boundary (`refs/tlda/proposals/...`) and
  admitted through `server/lib/build-dispatch.mjs`.
- **Atomic build publication:** `publishBuildInstance`
  (`server/lib/build-dispatch.mjs`) swaps `source/` and `output/` atomically
  under `serializedPublication` and leaves the prior render intact on any build
  failure.
- **Interactive daemon RPC priority:** `sourceSync.runInteractive`
  (`daemon/git-sync-manager.mjs`) ensures interactive `book edit`,
  `book complete`, and `project merge-main` RPCs preempt background daemon work
  while serializing per project.

## 3. Core Architecture: Server-Coordinated, Daemon-Executed Plumbing Sync

### Responsibility split

| Component | Authority | Responsibilities |
| --- | --- | --- |
| **Server** (`server/lib/completed-book-sync.mjs`, wired from `build-dispatch.mjs` and `routes/projects.mjs`) | Project records, `completedBook` metadata, accepted heads, build queue, quiet-window policy | Identifies eligible completed items for a primary book, coalesces `main` advances, checks quiet-window policy, dispatches background daemon sync RPCs, tracks in-flight sync jobs by `completedBook.id`, and CAS-updates `completedBook.revision` only after build publication succeeds. |
| **Daemon** (`daemon/completed-book-sync.mjs`, invoked via machine RPC `project-completed-item-sync`) | Local course Git repository (`refs/heads/main`, object database) | Verifies `courseBindingId`, verifies `oldRev` is an ancestor of `targetMain`, checks whether the item's closure or book-level build inputs changed between `oldRev` and `targetMain`, builds a closure-only revision commit from `targetMain` using Git plumbing (zero worktree/branch mutation), and pushes a proposal ref to `/git/<item>`. |

### Why no worktrees or temporary checkouts

Recreating `_projects/<item>` to sync a completed item would contend with the
filesystem, require binding/unbinding watchers, risk leaving orphan directories
after crashes, and conflict with explicit `tlda book edit`. Instead, the daemon
extracts only the files required to compute the item's closure from Git commit
`targetMain` into an ephemeral scratch directory (or reads trees via Git
plumbing, reusing the existing closure walk in `daemon/git-project-sync.mjs`),
writes the closure build-tree commit and filtered project-revision commit into
the course object database, pushes the proposal ref directly from the course
repository to the server's `/git/<item>` endpoint, and deletes the ephemeral
scratch directory in `finally`.

The course checkout's working tree, index, `HEAD`, `_projects/`, and
`source-bindings.<env>.json` are never modified.

## 4. Exact Trigger Points

Auto-sync has three explicit trigger points and one coalescing scheduler:

1. **Primary book publication on `main` (primary trigger):**
   When `publishBuildInstance` (`server/lib/build-dispatch.mjs`) publishes a new
   revision for the configured primary book (`primaryBook`) whose commit carries
   `Tlda-Source-Commit: <mainSha>`, the server enqueues a coalesced sync pass
   `(book, mainSha)`.
   - Covers direct edits committed on `main`, `tlda project merge-main`, and
     `tlda book complete` (all of which settle through the primary book on
     `main`).
2. **Daemon reconnect / startup reconciliation (catch-up trigger):**
   When the daemon owning `courseBindingId` completes `daemon-welcome` (and
   registers `source-bindings-set`), the server schedules a single background
   reconciliation check against the primary book's latest accepted
   `Tlda-Source-Commit` to catch any `main` advances missed while the daemon was
   offline or during a quiet window.
3. **Quiet-window expiry / explicit operator reconciliation:**
   When a server quiet window closes (or when an operator invokes an explicit
   CLI command such as `tlda book sync-completed [--dry-run]`), the server runs
   the same idempotent reconciliation pass.

### Coalescing and change-relevance filtering

- **Latest-wins coalescing:** Per `(book)`, the scheduler stores only the latest
  observed `targetMain`. If five commits land on `main` in rapid succession,
  intermediate commits are skipped; each completed item evaluates directly from
  its current `completedBook.revision` to the latest `targetMain`.
- **Two-tier change classification (computed on the daemon against Git):**
  Given `oldRev = completedBook.revision`, `targetMain`, and the item's declared
  `documentRoots`:
  1. Compute the changed paths:
     `git diff --name-only -z <oldRev> <targetMain>`.
  2. If the diff is empty (`oldRev === targetMain`): return `{ status: 'up-to-date' }`.
  3. Compute the item's relevant input set at both `oldRev` and `targetMain`:
     - **Item-closure inputs:** declared `documentRoots`, their transitive
       markdown/Quarto includes, chunk-sourced scripts, referenced assets/data,
       and `_metadata.yml` chain.
     - **Book-level build inputs:** `_quarto.yml` / `_quarto_book.yml`,
       `_quarto-*.yml` profiles, `shared/`, `_extensions/`, `bin/`.
  4. **If no changed path intersects the relevant input set:**
     Return `{ status: 'unchanged-inputs' }`. No proposal is pushed, no build is
     queued, and `completedBook.revision` remains `oldRev` (preserving
     `formedFromHead` continuity with zero churn).
  5. **If at least one changed path intersects the relevant input set:**
     Construct and push the new closure-only revision commit formed from
     `targetMain` (see §5).

### Rollout scope for book-level fan-out

A direct edit to one completed chapter changes only that item (fan-out = 1). A
book-level edit to `_quarto.yml` or `shared/` can affect every completed item
(fan-out = $N$). To prevent build storms on shared hardware:

- Completed-item sync dispatches with bounded concurrency (default: `1` build
  in flight at a time per book, configurable up to `2`) at **background build
  priority** (never preempting live-viewed active projects).
- Rollout is controlled by an explicit server config option, defaulting to
  disabled:
  - `off` (default): automatic sync disabled; only explicit dry-run inspection
    is available.
  - `item-closure`: automatically sync completed items when their own closure
    files change on `main`.
  - `all`: also sync completed items when book-level build inputs
    (`_quarto.yml`, `shared/`, `_extensions/`, `bin/`) change on `main`.

## 5. Revision Format and Invariants

Every auto-synced revision for completed item `<item>` MUST satisfy all of the
following invariants:

1. **No worktree, branch, or binding side effects:**
   Syncing never creates `_projects/<item>`, never creates
   `refs/heads/tlda/<item>`, and never adds `<item>` to
   `source-bindings.<env>.json`.
2. **Strict fast-forward ancestry on `main`:**
   The daemon verifies `git merge-base --is-ancestor <oldRev> <targetMain>` and
   `git merge-base --is-ancestor <targetMain> refs/heads/main`. If `main` was
   rewritten (non-fast-forward) or `targetMain` is absent, the daemon refuses
   loudly without modifying `<item>`.
3. **Continuity with the item's accepted server history:**
   - The daemon fetches `<item>`'s current server accepted head
     `acceptedHead = refs/tlda/source/<item>` into a temporary ref (without
     mutating any worktree ref) and verifies `acceptedHead === expectedAcceptedHead`
     (supplied by the server).
   - The new closure build tree commit `buildTreeCommit` is constructed from
     `targetMain` using the exact same closure rules as `daemon/git-project-sync.mjs`.
   - The new project revision commit `newRev` has parent `acceptedHead` (preserving
     linear server history so `publishBuildInstance`'s ancestry check passes) and
     carries trailers:
     - `Tlda-Build-Tree: <buildTreeCommit>`
     - `Tlda-Build-Tree-Scope: closure`
     - `Tlda-Source-Commit: <targetMain>`
     - `Tlda-Source-Operation: base-propagation`
     - `Tlda-Actor-Unknown: book-main-sync`
   - Because `Tlda-Source-Commit` equals `targetMain`, `formedFromHead` and
     `auditServerSourceHead` hold identically after completion sync advances
     `completedBook.revision` to `targetMain`.
4. **Atomic CAS on `completedBook.revision` after publication:**
   - `completedBook.revision` is **never** updated before the build for `newRev`
     succeeds and publishes.
   - Inside `publishBuildInstance`'s completion hook (or immediately upon
     publication confirmation), under `serializeProjectStoreOperation(item)` and
     `withBuildAdmissionsHeld`:
     - Verify `project.archived === true` and
       `project.completedBook?.id === expectedCompletedBookId` and
       `project.completedBook?.revision === oldRev`.
     - Update `project.json` with
       `completedBook: { ...project.completedBook, revision: targetMain }` using
       optimistic concurrency (`expected: bookProjectIdentity(project)`).
     - Emit `project-changed` so connected clients and `deriveBookCollections`
       observe the updated state.
   - Therefore, at every quiescent point:
     - `completedBook.revision` is an ancestor of `refs/heads/main`, AND
     - `formedFromHead(courseDir, acceptedSourceHead(item), completedBook.revision)`
       is `true`.
5. **Eligible items only:**
   Only projects with `archived === true`, `completedBook != null`,
   `completedBook.book === primaryBook`, and matching `courseBindingId` are
   eligible. Ordinary archived projects (no `completedBook`) and active projects
   (`archived === false`) are never touched.
6. **Interactive priority preserved:**
   Daemon RPC `project-completed-item-sync` runs at **background priority**
   (yielding whenever `activeInteractive > 0`) and acquires the per-project lock
   for `<item>` only. It never blocks interactive `book edit`, `book complete`,
   or `project merge-main` on unrelated projects.
7. **Quiet-window enforcement:**
   Sync passes check `requireServerQuietWindowClear('base-propagation', ...)`
   before pushing or admitting. While a quiet window is active, sync defers
   silently without raising spurious failures and resumes once the window ends.
8. **Post-sync source-Git maintenance:**
   After a completed item publishes and its `completedBook.revision` advances,
   prune transient proposal refs using the same archived-item maintenance path
   (`pruneSourceGitRefsAndScheduleRepack`) so completed repositories do not
   accumulate stale proposal refs.

## 6. State Machine and Lifecycle Interaction

```mermaid
stateDiagram-v2
    [*] --> Active: "classroom new / book link"
    Active --> Completed: "book complete (merge to main, close worktree)"
    Completed --> Syncing: "main advances & item inputs changed"
    Syncing --> Completed: "build published & CAS advances completedBook.revision"
    Syncing --> CompletedStale: "build or push failed (prior page & revision kept)"
    CompletedStale --> Syncing: "newer main commit fixes input"
    CompletedStale --> Active: "book edit (reopens at old completedBook.revision)"
    Syncing --> Active: "book edit (cancels sync, CAS refuses late publish)"
    Completed --> Active: "book edit (reopens at completedBook.revision, updates to main)"
```

### Interaction with `tlda book edit <item>`

`POST /api/projects/:name/edit` (`server/routes/projects.mjs`) runs under
`serializeProjectStoreOperation(name)`:

1. **Pre-edit cancellation:** Before dispatching `project-book-edit` to the
   daemon, the server cancels any queued or running completed-item sync job for
   `name` (via the build queue's existing cancel path) and waits for any active
   publication lock on `name` (`serializedPublication(name, ...)`).
2. **Stale sync publication guard:** Every build admitted by completed-item sync
   carries `completedBookId: completedBook.id` on its queue metadata. Before
   `publishBuildInstance` swaps output for such a job, it re-reads `project.json`
   under `serializeProjectStoreOperation`: if `project.archived !== true` or
   `project.completedBook?.id !== job.completedBookId`, publication is refused
   as `superseded` (`reopened-during-sync`) and nothing is swapped or written.
3. **Already-synced reopen fast path:** If auto-sync already advanced
   `completedBook.revision` to current `main`, `editCompletedBookItem` recreates
   `_projects/<item>` directly at `main`, passes `auditServerSourceHead` against
   the auto-synced accepted revision (whose `Tlda-Source-Commit` equals `main`),
   and `updateReopenedItem` observes `head === main` and skips any extra merge
   or submission.
4. **Unchanged-item reopen path:** If auto-sync skipped `<item>` because `main`
   only modified unrelated files, `completedBook.revision` is still `oldRev`
   (matching the accepted revision's `Tlda-Source-Commit`). `editCompletedBookItem`
   passes `auditServerSourceHead` at `oldRev`, then `updateReopenedItem`
   fast-forwards `tlda/<item>` to current `main` exactly as it does today.

### Interaction with `tlda book complete <item>` and `tlda project merge-main <item>`

- Both commands merge `tlda/<item>` into `refs/heads/main`.
- The primary book checkout on `main` settles the merged tree and publishes a
  new primary-book revision carrying the new `main` SHA.
- That primary-book publication triggers the completed-item sync scheduler.
  - The item that was *just* completed already has
    `completedBook.revision === mainSha` (or is at the merge commit where its
    closure matches `main`), so it is a fast no-op.
  - Other previously completed items are evaluated; only those whose inputs
    actually changed (for example, `_quarto.yml` updated by the newly completed
    item) queue background sync builds.
- Because `tlda book complete` assigns a fresh `completedBook.id = randomUUID()`,
  any stale sync attempt from an earlier completion cycle is rejected by the
  `completedBook.id` CAS check.

### Interaction with `readLinkedBookRenderMetadata`

`readLinkedBookRenderMetadata` (`server/lib/book-render-metadata.mjs`) reads a
completed item's stand-in metadata (`title`, `number-sections`, `number-offset`,
`output-file`, `ready`) directly from the item's accepted revision
(`refs/tlda/source/<item>`). Once auto-sync publishes an updated revision from
`main` (for instance, flipping `ready: true` or fixing a chapter title directly
on `main`), subsequent builds of the primary book and active sibling chapters
automatically pick up the updated metadata with no special-case code in
`book-render-metadata.mjs`.

## 7. Failure Modes and Rollback Handling

| Failure point | System behavior | State after failure | Recovery path |
| --- | --- | --- | --- |
| Course checkout missing, offline daemon, or `courseBindingId` mismatch | Daemon RPC fails before any Git write; server records observation with timestamp and backs off per `(book, targetMain)`. | Prior retained output, accepted head, and `completedBook.revision` untouched. | Automatic retry on next daemon reconnect (`daemon-welcome`) or next `main` advance. |
| `completedBook.revision` is not an ancestor of `targetMain` (history rewrite on `main`) | Daemon refuses before constructing any commit, reporting both SHAs inline. | Prior retained output, accepted head, and `completedBook.revision` untouched. | Explicit operator inspection / `tlda book edit` + repair. No automatic force-push or reset. |
| Push refused with `WrongHead` (server accepted head moved concurrently) | Daemon returns `{ status: 'wrong-head', head }`; server aborts sync attempt without retrying the stale base. | Whatever advanced the server head (e.g. a concurrent `book edit`) stands untouched. | None needed if reopened; next reconciliation re-evaluates if still completed. |
| Quarto render / build fails (e.g. broken syntax or missing macro committed on `main`) | Build worker reports failure; `publishBuildInstance` does **not** swap `output/` or `source/`; `completedBook.revision` does **not** advance. Server records one deduplicated warning per `(item, targetMain)`. | Previous working rendered page remains served; `completedBook.revision` stays at last good commit. | Next commit on `main` fixing the defect triggers a new coalesced sync pass, builds cleanly, and advances `completedBook.revision`. |
| Crash or restart after `publishBuildInstance` succeeds but before `completedBook.revision` CAS writes | Accepted head `refs/tlda/source/<item>` now carries `Tlda-Source-Commit: targetMain`, while `project.json` still has `completedBook.revision === oldRev`. | Output and accepted source are already at `targetMain`. | On next reconciliation, the daemon/server detects `parseSourceCommitTrailer(acceptedHead) === targetMain` (and `oldRev` is an ancestor of `targetMain`) and completes the idempotent CAS advance of `completedBook.revision` to `targetMain` without re-rendering. |
| Concurrent `book edit` arrives while sync build is running | `POST /:name/edit` cancels the sync job; even if publication races, `completedBook.id` CAS rejects publication before any swap or metadata write. | Reopened editing checkout and active project state stand intact. | Normal editing lifecycle. |
| Server quiet window active | Scheduler defers sync pass without error or failure badge. | Unchanged. | Catch-up reconciliation once quiet window ends. |

### Failure message contract

Every failure emitted by completed-item sync MUST carry inline:
- project name, primary book name, and `completedBook.id`,
- `oldRev`, `targetMain`, and `acceptedHead` SHAs,
- observation timestamp and exact underlying cause (Git stderr, build error, or
  CAS mismatch), and
- exact next action when operator intervention is needed (never an opaque
  pointer to logs).

## 8. Acceptance Test Plan

All acceptance tests run against temporary Git repositories and isolated project
stores (never against a live course checkout), using real Git plumbing, real
`completed-book-item.mjs` audits, and `build-dispatch.mjs`:

1. **Direct edit to completed item on `main`:**
   - Complete `chapter-a`, edit `chapters/chapter-a.qmd` on `main`, and trigger
     sync.
   - Verify: new revision accepted with `Tlda-Source-Commit === newMain`,
     updated HTML published to `output/`, `completedBook.revision === newMain`,
     `project.archived === true`, zero `_projects/chapter-a` directory, zero
     `refs/heads/tlda/chapter-a` branch, and `chapter-a` remains unbound.
2. **Unrelated edit on `main` is a no-op:**
   - Edit `chapters/chapter-b.qmd` on `main` (touching nothing in `chapter-a`'s
     closure or book-level files).
   - Verify: `chapter-a` returns `unchanged-inputs`, zero proposal pushes, zero
     builds queued, `completedBook.revision` stays at `oldRev`.
3. **Book-level edit on `main` under `all` vs `item-closure` mode:**
   - Edit `_quarto.yml` or `shared/helpers.qmd` on `main`.
   - Under `item-closure`: completed items do not rebuild.
   - Under `all`: affected completed items rebuild sequentially within the
     configured concurrency cap (`<= 1`) and yield immediately to an interactive
     `book edit` / `book complete` RPC.
4. **Seamless `book edit` round-trip after auto-sync (and after skipped sync):**
   - Run `editCompletedBookItem` on (a) an auto-synced item (`completedBook.revision === main`)
     and (b) an unchanged skipped item (`completedBook.revision === oldRev < main`).
   - Verify: both pass `auditServerSourceHead`, recreate `_projects/<item>` on
     `tlda/<item>`, leave the checkout at `main` (case (a) as no-op, case (b)
     via fast-forward), and re-complete cleanly.
5. **Concurrent `book edit` race safety:**
   - Pause an auto-sync build mid-flight, execute `POST /:name/edit` to reopen
     the item, then release the paused auto-sync build.
   - Verify: the late auto-sync publication is rejected on `completedBook.id`
     mismatch, does not overwrite the reopened project's `output/` or
     `project.json`, and leaves `archived: false, completedBook: null`.
6. **Build failure preservation and recovery:**
   - Commit a broken edit to a completed item on `main` and trigger sync.
   - Verify: prior `output/` bytes remain served, `completedBook.revision`
     remains `oldRev`, one failure warning is recorded (not repeated on re-check
     of the same `targetMain`).
   - Commit a fix on `main` and trigger sync; verify build succeeds, new page
     publishes, and `completedBook.revision` advances to the fix commit.
7. **Crash recovery between publication and metadata CAS:**
   - Simulate accepted head carrying `Tlda-Source-Commit: targetMain` while
     `completedBook.revision` still points to `oldRev`.
   - Run reconciliation; verify `completedBook.revision` advances to `targetMain`
     via CAS without queuing a duplicate build.
8. **Safety refusals (negative controls):**
   - Non-fast-forward `main` rewrite -> refused loudly, state untouched.
   - Changed `courseBindingId` -> refused loudly, state untouched.
   - Ordinary archived project (no `completedBook`) -> ignored.
   - Active book item (`archived: false`) -> ignored.
   - Quiet window active -> deferred without error, catches up after window
     clears.
9. **Burst coalescing:**
   - Push 4 consecutive commits to `main` touching a completed item while the
     first sync is paused; verify intermediate commits are skipped and only the
     latest `main` commit is built next.
10. **Metadata propagation to `readLinkedBookRenderMetadata`:**
    - Update `title` and `ready: true` of a completed item on `main`, let
      auto-sync publish, then call `readLinkedBookRenderMetadata` from the
      primary book and a listed sibling; verify both observe the updated
      metadata.

## 9. Open Decisions Before Implementation

1. **Default fan-out policy:** Should production start in `item-closure` mode
   (rebuilding completed items only when their own files/includes/data change)
   before opting into `all` (rebuilding all completed items on `_quarto.yml` /
   `shared/` edits)? Recommendation: **yes**, roll out `item-closure` first,
   measure build queue load on a copy of a real book, then enable `all` with
   concurrency cap `1`.
2. **Release-mark propagation (`ready: true`):** Confirm whether editing a
   completed item's front matter directly on `main` should automatically
   propagate to its retained page and book metadata (as designed here), or
   whether certain completed items require an explicit opt-out flag.
3. **Approval to enable live execution:** Implementation code will ship behind
   `bookCompletedItemAutoSync: 'off'` by default; enabling it on any live course
   remains a separate operator approval step.
