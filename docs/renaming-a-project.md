# Renaming a project

A project's name is its address: `/docs/<name>/…`, `?project=<name>`,
`<name>@<hash>` in chat, the `tlda/<name>` branch in a linked checkout. Renaming
moves the project to a new name everywhere that name is the project's own, and
keeps the old name pointing at it.

```sh
tlda project rename <project> --name <new-name>
```

A new name is lowercase letters, digits and hyphens, starting with a letter or
digit. `--name` runs on its own; `--title` (the display title) and `--dir` (the
checkout's directory) are separate renames.

When a checkout sits inside another repository's directory, as a paper kept
beside its analysis code does, this renames the directory around it:

```sh
tlda project rename <project> --outer-dir <name>
```

The checkout, everything else in the directory, the agents working anywhere in
it and both repositories' worktrees move together, and a step that fails puts
all of it back. It refuses, changing nothing, unless that directory is the
checkout's direct parent, is the top of its own Git repository, and holds no
other linked project, or while Git is busy in either repository.

An Antigravity conversation records the directory it started in and runs its
shell commands there. The next wake after a move records the new directory
(`agent-launch/harness/agy-conversation-directory.mjs`), so an Antigravity
agent that is awake during the move has to be hibernated and woken before its
commands work again.

## What moves

- **On the server:** the project's directory and record, its revision history
  and build history, retained builds, and the rows that name it: the
  project's tracked files, its build queue entries, its document history,
  classroom assignments that use it, agents' current `project:` label,
  `doc:` subscriptions, shared documents, and the reading positions, guides and
  deck depths people keep for it. Other projects that point at it (a
  projection's source, a book's completed item, a picker parent) are updated.
- **In each linked checkout:** its refs and work branch (`tlda/<new>`), its
  binding, and the `tlda` remote when it names this project. A course item's
  directory moves from `_projects/<old>` to `_projects/<new>`, and because a
  course item's name is its `.qmd` file's name, the file is renamed too, with
  the book's references to it (the `_quarto.yml` chapter entry, links from other
  chapters), as one commit on the item's branch. A file outside the book that
  names the old file, such as a course schedule, is left as it is and named in
  the rename's report.
- **A sandbox branch** `tlda/<old>` on a sandbox remote is replaced by
  `tlda/<new>`; the old branch is deleted only when everything on it is already
  in the new one. If the old branch was the repository's default on GitHub, the
  new one becomes the default. This runs in the background; the command names the log that
  records what it did, including any remote it left alone.
- **Open tabs** on the project move to the new name.

## What the old name does afterwards

- **Reading** under the old name (`/docs/<old>/…`, `/static/<old>/…`, the
  project's API, `?project=<old>`, `<old>@<hash>`) leads to the same place under
  the new name.
- **Writing** under the old name is refused, naming the new name: a save, a
  push from a checkout that has not followed the rename yet, an API change.
  A checkout's save is kept on its work branch, and the person who saved it is
  told once, with the command that finishes the rename on that machine.
- **The old name is reserved.** No other project can take it, and renaming
  A to B and then B to C leads A straight to C.

History stays as it was written: chat messages, events, transcripts and
commits keep the name they used, and reach the project through the old name.

## When a rename is refused

The rename checks everything first and refuses, changing nothing, when:

- the new name is another project's, or another project's former name;
- the project is the server's configured primary book;
- a build of it is queued or running (rename once it finishes);
- a linked checkout's machine is offline, or its daemon does not have the
  rename (the message names the daemon's version);
- that daemon could not rename the checkout now: it is still starting (the
  message says how many checkouts it has opened and checked), the project is busy, a merge
  is in progress, or the new name's branch is taken.

## When a rename stops partway

If the server renamed the project but a checkout's machine did not follow
(the connection dropped, the machine restarted), the command says so and
prints itself: run the same command again and it finishes, doing only what is
left. Until then, the old name still leads to the project, and saves from that
checkout are refused naming the new name.

What stays behind in a browser: per-browser state kept under the old name
(an editor's face, a slide index, a cached page) starts fresh once.
