# Paper ⇄ Lean column stress suite

Browser stress tests for the column read beside a TeX paper
(`src/besidePaperRestack.ts`, `src/hooks/columnHandle.ts`) and for the
annotation viewer opened from it. They drive the running app in Chromium with
a real mouse and wheel. They measure shape geometry, the saved offset
`tlda-paper-lean-offset:<project>`, the camera, the frames inside each section,
long animation frames and screenshots.

## Files

- `stress.mjs`: the column cases, each repeated `--runs` times.
  - `stationary`: a rebuild lands while the reader holds still.
  - `drag`: drag the bar and release; nothing moves after mouse-up.
  - `rebuild-drag`: a rebuild lands during a drag.
  - `marker`: click a "Lean · <item>" marker on the paper.
  - `names`: click Lean names and notation symbols.
  - `path`: follow a chain of names in the viewer, then Back.
  - `panzoom`: fast pans and zooms, with no frame over 200 ms.
  - `two-tabs`: a drag in one tab doesn't move the other's column.
- `viewer-wheel.mjs`: open and pin an annotation viewer, wheel past both ends,
  move it by its strip, resize it by its corner, then wheel again. It records
  whether the main camera or the viewer's clip moved.
- `make-paper.mjs`: writes the synthetic fixture paper (two targets, 28 column
  items). Results from it are fixture-based.
- `lib.mjs`: the shared instruments, including the per-frame recorder and the
  store-write log with stacks.

## Running

The app and the section frames must share one origin. Serve the built app
(`npx vite build`, then the server serves `dist/`), not the Vite dev port: on
a separate port every section frame is cross-origin, and clicks and text
checks inside it cannot work.

```sh
# Fixture: rebuilds are made by rewriting the linked checkout.
node tests/viewer-stress/make-paper.mjs <dir>   # then git init/commit and tlda project link stress main.tex supplement.tex
node tests/viewer-stress/stress.mjs --origin http://localhost:5176 --project stress \
  --rebuild local:<dir> --runs 3 --offsets 0,small,large --label fixture-based

# A hosted copy: someone else triggers the rebuilds; the suite waits for each landing.
node tests/viewer-stress/stress.mjs --origin https://<host> --project <copy> --proxy socks5://localhost:1055 \
  --rebuild wait --viewport 2499x1289 --zoom 1.012 --marker "Theorem 3.1" --runs 6
```

Results go to `<out>/results.json`, with screenshots alongside.
