# Side-by-side columns

A column beside the paper is there to be compared with it: an old version of
the paper, or the paper's Lean. Two texts can't be compared until they are
level, and only the reader knows which lines they want level. So:

**Every side-by-side column has the handle that brings it level with the paper.
A column without it is not usable.** It is part of the column, not an extra. It
is the same handle whatever the column holds, and there is no setting that
leaves it out or makes it differ.

## The handle

The grey line in the gutter beside the column (`src/hooks/columnHandle.ts`).

- Dragging it up or down moves the column up or down beside the paper, exactly
  as far as the hand. A strongly horizontal drag moves it left or right. The
  paper and the view don't move.
- It can be seen without knowing where to look, brightens under the pointer,
  and is as easy to grab as the gutter is wide, by mouse, finger or Pencil.
- It is there before the column's first page is, while an old version is still
  compiling, and as far down a long paper as the reader goes.
- It belongs to this tab. It isn't synced, can't be selected or erased, and
  another tab opening the paper doesn't take it away.
- A rebuild in the middle of a drag doesn't end the drag.

## Adding a column

Use `ColumnHandle`, and create it where the column itself is created, before
anything that waits for the network. `PageColumn.sync` in
`src/hooks/usePageColumn.ts` (old versions) and `watchBesidePaper` in
`src/besidePaperRestack.ts` (Lean) are the two there are. If a column seems to
need a handle that looks or behaves differently, change the handle for all of
them.

## Checking it

The release checks `history` and `lean` open each kind of column in a real
browser and drag its handle both ways, on a laptop, an iPad and an iPhone. A new
kind of column needs the same step.
