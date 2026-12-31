# Preview and push Overleaf changes

Use an explicit manual push after the owner approves the reviewed operation in
chat. Read the message and confirm it covers this checkout, commit and
Overleaf destination. The daemon checks that the cited ID is a stored chat
with `fleet:skip` as its recorded sender. It reads the chat through the
configured Fleet server’s existing authenticated event endpoint. The caller
interprets the message and confirms the approval applies to this push.

From the linked checkout, preview the outgoing history with the following
command. Add `--project <name>` from elsewhere on the checkout’s machine.

```sh
tlda project remote preflight overleaf
```

- **Destination.** The remote can be named `overleaf` or use an existing alias
  such as `origin` or `coauthor`. It must have one matching Overleaf fetch and push
  address. The command reads the destination’s default branch live.
- **Source** is the clean `tlda/<project>` work branch and its reachable
  Git history. Review `files` (the whole tree), `changedFiles` (the net
  change) and `historyFiles` (paths in outgoing commits, even removed ones).
  Include figures, code and other tracked files in the review.
  `untrackedFiles` lists what is in the folder and will not be sent. Look
  there for a file the paper needs that nobody has committed.
- **Scope** follows the checkout. Review separate main and supplement
  projects independently. A whole-branch export cannot separate files
  that share history.

Preflight reads the remote branch tips without fetching objects or changing
refs. If the remote tip is missing locally, preflight cannot distinguish
incoming commits from divergent history. Both cases need review. An
explicit `tlda project remote pull overleaf` still fetches and merges the
remote branch into the local checkout. Resolve any conflict locally.

After review and explicit permission, run the command for the same remote.
Use `--revision <sha>` with the full source commit from a prior preview.

```sh
tlda project remote push overleaf --approval 'chat#<id>'
```

The CLI captures the checkout, source commit, destination, branch and remote
tip. The local daemon checks them again before pushing that one commit and
reads the remote branch back to verify it. A changed remote tip or unmerged
collaborator work requires another review. Only a fast-forward is eligible.
The checkout may contain an untracked `.tlda-daemon.yaml`. Uncommitted edits to
a tracked copy still make the checkout dirty. Review committed copies in the
preflight history, even when the file has been deleted from the current tree.

The daemon leaves any saved idle setting untouched and never schedules it.
It has no operation to enable, replace or clear such a setting.

## Runtime requirements

The manual command requires an updated CLI and local daemon, and a Fleet
server that already serves the authenticated event lookup.
The server and Git bridge still refuse Overleaf on the generic push path.
**Upgrade the receiving daemon before rollout.** Releases that predate the
Overleaf refusal could accept unchecked requests or run saved timers.

The [credential helper](overleaf-access.md) and the per-repository
`bin/overleaf-pre-push.mjs` hook check reference syntax and restrict raw
agent pushes. The manual command performs the Fleet lookup separately.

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

These checks use local bare repositories, a second clone and disposable Fleet
chat records. Live verification also requires the daemon’s Git credentials and
access to the intended Overleaf project.
