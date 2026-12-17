# Push to Overleaf

From the linked checkout, use the chat ID that explicitly approves sending
these changes to this Overleaf project. A request to finish the work alone
doesn’t authorize a push. Review the committed changes, including figures.
The whole Git history reachable from that commit goes to the remote.

```sh
tlda project remote push overleaf --approval chat#<approval-message-id>
```

The command reads the live branch of the remote named `overleaf`. If it
reports incoming edits, run `tlda project remote pull overleaf`, review the
merge, then repeat the push if the approval still covers it. Stop on a
conflict. Never force a push or use raw Git to publish from an agent session.

`verifiedRemoteCommit` identifies the commit read back from Overleaf.
Check the requested files at that commit. A Git result cannot establish
that Overleaf compiled the paper or that a collaborator viewed it.

## How the guards work

The CLI checks for an approval reference before contacting the named
Overleaf remote. It sends the checked commit to the daemon. The daemon
refuses a commit outside the project branch’s history.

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

Run the isolated command check with:

```sh
node --test tests/overleaf-pre-push.test.mjs
```

This creates disposable local repositories with synthetic text and local bare
remotes. It does not contact Overleaf, push a paper, use credentials, install a
real hook, or change a real remote. Passing it establishes the local helper
behavior, not installation or protection of existing paper repositories.
