# `@tlda/documentary` — Explorable TLDA Documentary

Self-contained authoring compiler and quiet static browser player for curated, time-warped TLDA research documentaries.

## Design Goals
- **One authored artifact** for live talk projection and independent browser exploration.
- **Four histories on one curated axis:** contemporaneous conversation, saved manuscript source revisions, visible TLDA builds/annotations (kept distinct from saved source so build/render lag renders truthfully), and presentation/camera state (with explicit `unknown` archival states).
- **Guided playback + free exploration + exact return:** optional author audio (guided cue clock works with zero audio), `pauseBefore` dramatic beats for live talks, explorable side paths, and single-click (`R`) exact return to the guided moment and view.
- **Readable transcript with deep links:** `#m=<cueId>&t=<sec>&side=<id>&pane=<pane>` restores exact moment, view, and visible build across reloads.
- **Quiet static export under any arbitrary subpath:** zero TLDA server, account, CDN, or install required; KaTeX and all relative assets are vendored locally.
- **Strict allowlist privacy boundary:** only curated fields in `manifest.json` are compiled. Keep private archival evidence mappings in a separate sibling `evidence-key.md`/`.json` (never bundled).

## Repeatable Authoring Workflow

1. Author a `manifest.json` following schema `tlda-documentary/v1` (see `fixtures/synthetic-vignette/manifest.json` for a complete synthetic example) plus any optional local relative files under `assets/`.
2. Validate the allowlist manifest:
   ```sh
   node packages/tlda-documentary/bin/tlda-documentary.mjs validate path/to/manifest.json
   ```
3. Compile into a self-contained static bundle:
   ```sh
   node packages/tlda-documentary/bin/tlda-documentary.mjs build path/to/manifest.json --out path/to/dist
   ```
4. Audit the static bundle (privacy, subpath-relative URLs, no excluded files):
   ```sh
   node packages/tlda-documentary/bin/tlda-documentary.mjs audit path/to/dist
   ```
5. Serve locally under any arbitrary subpath:
   ```sh
   node packages/tlda-documentary/bin/tlda-documentary.mjs serve path/to/dist --subpath /talks/learning-to-look/ --port 4173
   ```

## Keyboard Shortcuts
- `Space` — Play / Pause (or reveal & continue when paused at a `pauseBefore` beat)
- `←` / `→` — Previous / Next guided moment (`Shift+←/→` scrubs ±5 s)
- `R` — Return to exact guided moment and view
- `T` — Toggle readable transcript drawer
- `Esc` — Exit side path (returning to guided moment) or close transcript
