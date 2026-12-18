# Push to Overleaf

From the linked checkout, run preflight, review the result, then send
with the chat ID explicitly approving these changes to this destination.
A request to finish the work alone doesn’t authorize a push.

```sh
tlda project remote preflight overleaf
tlda project remote push overleaf --approval chat#<approval-message-id>
```

Replace each angle-bracket placeholder before running a command. Add
`--project <name>` to work from elsewhere on the checkout’s machine.

- **Destination** is the secondary remote named `overleaf`. It must have
  one matching fetch and push address. The command reads its default
  branch live. No guess between `main` and `master` is needed.
- **Source** is the clean `tlda/<project>` work branch and its reachable
  Git history. Review `files` (the whole tree), `changedFiles` (the net
  change) and `historyFiles` (paths in outgoing commits, even removed ones).
  Include figures, code and other tracked files in the review. Git sends
  one branch, with no extra tags or submodule pushes.
- **Scope** follows the checkout. For separate main and supplement projects,
  use each project’s own checkout, destination and approval. A whole-branch
  export cannot separate files that share history. Leave it off if that
  history exceeds the approved scope.
- **Result** gives `verifiedRemoteCommit` after reading the destination
  back. `unchanged` skips a duplicate. If edits arrive after dispatch,
  `new-edits` identifies pending local work. Git cannot confirm compilation
  or what a collaborator sees.

## Idle export

Idle export starts **off**. Only enable it with separate explicit approval
for repeated exports of this project’s whole work branch to this exact
remote and branch. A one-time push approval does not cover it.

```sh
tlda project remote idle overleaf on --approval chat#<ongoing-approval-id>
tlda project remote status overleaf
tlda project remote idle overleaf off
```

The default is one hour. Set `--idle-seconds 1800` on the enable command
for half an hour. The local daemon keeps the setting in this source
binding and starts a fresh interval on restart. Edits reset the timer.
Dirty, staged and untracked work waits for a clean checkout. The daemon
also checks the branch and index at least once a minute while idle.
Status shows the latest observation, its time and reason. The daemon log
retains the sequence. Turn idle export off when approval ends.

## Incoming changes, retry and restore

- Incoming commits or divergent history stop export. Review both sides.
  If a merge is appropriate, run `tlda project remote pull overleaf`,
  stop on conflict and review the result. No export merges or forces a push.
- A failed push or uncertain readback pauses idle export. Repeat preflight.
  If the intended commit is already there, no push is needed. Otherwise
  retry the approved command with the same commit. Resume with `idle overleaf on`
  only if the ongoing approval still covers the reviewed scope.
- To restore an earlier tree, turn idle export off. Confirm the remote
  still has exactly the changes to undo. In a clean checkout, use
  `git revert --no-edit <commit>` for a single ordinary commit. Review
  the new tree against the intended prior tree, then preflight and send
  with explicit approval for the restore. Stop for review if another
  commit intervened or the revert conflicts. Both commits remain in history.

## How the guards work

The CLI requires approval before contacting the remote for a push. The
daemon repeats the checks, including the destination, work branch, clean
checkout and fast-forward ancestry, before sending a pinned commit.
An alias for an Overleaf URL cannot skip this route. The idle setting
is local to the machine and project. Changes to the destination or
default branch stop it. The regular two-way Git polling bridge merges
incoming changes, so a checkout using it cannot opt into this mode.

The [credential helper](overleaf-access.md) and the per-repository
`bin/overleaf-pre-push.mjs` hook reject raw agent pushes. They check
reference syntax only. The caller must read the approval and any later
instructions. Never set a standing approval in a shell profile.

The name `overleaf` and the hosts `overleaf.com` and `git.overleaf.com` identify
Overleaf destinations, including an Overleaf URL supplied directly to Git.
Coauthor copies on arbitrary hosts cannot be identified from their URLs alone.
The helper also reads the boolean Git setting
`remote.<name>.tldaApprovalRequired`. That mapping must be established when the
existing remote is integrated. No mapping or hook is installed by this helper.
Ordinary unclassified remotes retain their existing behavior and tracking.

An integrating pre-push hook runs the helper **before** its existing hook, stops
on refusal, then executes the existing hook with the original arguments and
stdin. The helper does not read stdin or change Git config. Do not overwrite an
existing hook. The local test composes the two hooks and verifies both the exact
ref stream and the existing hook's refusal behavior.

## Verification

Run the CLI and hook checks serially using disposable local Git repositories.

```sh
node bin/cli-project-remote-bound-checkout-test.mjs
node --test --test-concurrency=1 tests/overleaf-pre-push.test.mjs tests/overleaf-credential.test.mjs
```

These checks use local bare repositories, a second clone and synthetic
approval references. They establish no real credential, hook installation
or Overleaf access.

A service smoke test requires separate authorization for a disposable
Overleaf project with Git enabled. Use an already linked disposable
checkout and its [authorized Git credential](overleaf-access.md).
Review preflight, send one harmless committed edit, then confirm the
remote commit, file and compile result in the signed-in editor. To test
idle export there, obtain separate ongoing permission, make one more
edit, observe one verified update and turn it off. Never use a live
paper for this check.
