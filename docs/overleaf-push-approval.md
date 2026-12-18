# Preview Overleaf changes

**Manual and idle export are unavailable.** A chat ID alone cannot establish
that the project owner approved this commit and destination. Repeated sends
also require a revocable approval for the exact checkout binding, source
branch, destination address and target branch. tlda cannot verify either
permission, so it refuses both kinds of export.

From the linked checkout, preview the outgoing history with the following
command. Add `--project <name>` from elsewhere on the checkout’s machine.

```sh
tlda project remote preflight overleaf
```

- **Destination** is the secondary remote named `overleaf`. It must have
  one matching fetch and push address. The command reads its default
  branch live. No guess between `main` and `master` is needed.
- **Source** is the clean `tlda/<project>` work branch and its reachable
  Git history. Review `files` (the whole tree), `changedFiles` (the net
  change) and `historyFiles` (paths in outgoing commits, even removed ones).
  Include figures, code and other tracked files in the review.
- **Scope** follows the checkout. Review separate main and supplement
  projects independently. A whole-branch export cannot separate files
  that share history.

Preflight reads the remote branch tips without fetching objects or changing
refs. If the remote tip is missing locally, preflight cannot distinguish
incoming commits from divergent history. Both cases need review. An
explicit `tlda project remote pull overleaf` still fetches and merges the
remote branch into the local checkout. Resolve any conflict locally.

## Existing idle settings

```sh
tlda project remote status overleaf
tlda project remote idle overleaf off
```

An updated daemon reports a saved setting as `paused` and never schedules
it, including after restart. Turning it off explicitly clears that setting.
A project without a setting reports `off`. Enabling or replacing a setting
is unavailable.

## Upgrade the daemon first

The updated daemon refuses exports from both old and new clients. The
updated CLI and server refuse named Overleaf pushes before forwarding
them. The CLI also checks aliases in a locally visible checkout. Only the
daemon can check the checkout’s actual push URLs at dispatch, including
aliases used by the Git bridge. **Upgrade the receiving daemon before
rollout.** Older daemons can still accept unchecked requests or run
previously saved timers. Updating a client alone cannot stop them.

The [credential helper](overleaf-access.md) and the per-repository
`bin/overleaf-pre-push.mjs` hook check reference syntax and restrict raw
agent pushes. They cannot verify owner approval. Their diagnostic messages
may still name the unavailable push command.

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
