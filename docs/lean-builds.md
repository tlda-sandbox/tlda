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
