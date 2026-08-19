# How the new sync works

**One sentence: your paper is a chain of git commits, and the only question the
server ever asks is "does this commit sit directly on top of the one I have?"**

Everything else is what happens when the answer is no.

---

## What a revision is

**A revision is a commit. The files in it are the commit's tree.** There is no
list of what belongs to the paper stored anywhere else — the tree *is* the list.

That one choice removes a whole class of failure you have been living with.
Before, a push carried the bytes *and* a separate list saying what the project
contained, and the two could disagree. When they did, you got the two states
your papers are in right now:

- **`survival`** — five files you edited never arrived. The bytes went, the list
  did not name them.
- **`talk-opening`** — thirty files the server insists exist that your disk does
  not have. The list names them, the bytes were never there.

**Neither is expressible now.** A file is in the paper because it is in the tree.
A file with no bytes cannot be in a tree, and a tree cannot name a file it does
not carry.

## What is in the paper

**The transitive closure of the document roots** — your rule, unchanged. Start at
the main file, follow what it includes, follow what those include. A file on disk
that nothing includes is not in the paper.

**This works today for Markdown. For LaTeX it is written and not yet connected** —
until it is, LaTeX membership is still the old directory walk, so a stray `.tex`
in the folder still counts as part of the paper. That is the one gap between what
I am describing and what is running.

---

## When you edit a file

1. The daemon on your machine notices.
2. It commits **the whole paper** as it stands, in your own checkout.
3. It sends the server the commits the server does not have.
4. **The server accepts if your commit sits directly on its head.** Otherwise it
   refuses and says which commit it actually has.

**That is the entire decision.** No merge on the server, no reconciliation, no
"which side is newer". Fast-forward, or refuse.

## When someone else edited too

The server refuses your push, because your commit sits on a head that has moved.
**Your machine — not the server — resolves it**, because your machine is the one
holding your change:

1. It fetches their commit.
2. It three-way merges: **the common ancestor**, **your working copy**, **their
   accepted version**.
3. It writes the merged text into your checkout.
4. It proposes again.

**Per file, and this is the whole of it:**

| | |
|---|---|
| only they touched it | you get their version |
| only you touched it | yours stands |
| both, different places | merged — both edits survive |
| they deleted it, you did not touch it | it leaves your checkout |
| **both, the same lines** | **stops. Nothing is proposed.** |

**That last row is the one that matters.** It does not pick. It puts the two
versions in the file with markers, tells you, and proposes nothing until you
settle it.

## When their accepted revision lands on your disk

The mirror image, and it is the careful one. For each file it has three
fingerprints — **what the revision expects your file was**, **what it should
become**, **what is actually there** — plus whether you have an unpushed edit of
it.

**It writes only where it can prove you did not touch the file.** If your copy
has moved off what the revision expected, or you have an unpushed edit of it,
**your bytes stay and it stops.**

**It never writes conflict markers into a file arriving this way.** That was
tried, and on 2026-08-17 it wrote both copies into a paper you were dictating
into three times — once turning a 282KB document into a 564KB mess. The conflict
is something to be told about; it is not something to put in your prose.

---

## Why it is built this way

**Because the only irreplaceable thing anywhere in this system is text you have
typed and not yet pushed.** Everything else exists somewhere else. So every rule
above is the same rule: **never overwrite what only exists on your disk, and when
you cannot be sure, do nothing and say so.**

Doing nothing is recoverable. Overwriting is not.

**And a refusal is never a dead end.** Every refusal names the commit it was
refused against, and your machine can always rebase onto it and try again — so
there is no stuck state to clear by hand, which is what the old path had and what
kept `talk-opening` unpushable for four days.

---

## What I have NOT established

**I am not telling you sync works.** Here is exactly what stands behind it:

- **Verified:** 15 tests over the accept, the refusal-and-rebase path, the
  three-way merge, the hold on conflict, and the file-landing rules. Plus 9 unit
  tests. The branch typechecks clean.
- **Not verified:** **none of this has run against `survival` or `talk-opening`.**
  It is a merged branch, not a deployed one, and no paper of yours has been
  pushed through it.
- **Known cost:** the new accept is **1.73× slower** than the one it replaces
  (measured, seven runs each). The chief ruled it lands anyway — correctness is
  the reason for the change, speed never was. Separately, **both** the old and
  new accept take about 6.6s for twenty small files, which nobody has explained
  and this work neither causes nor fixes.
- **Inference, not code:** that this fixes `survival` and `talk-opening`
  specifically. The failure class those are in is unrepresentable now, which is
  why I expect it — **but expecting is not the same as having watched it happen,
  and I have not watched it happen.**
