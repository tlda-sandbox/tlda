# Contributing to tlda

Thank you for your interest in contributing to `tlda`. Suggestions, bug reports,
documentation improvements, and pull requests are welcome. Prior web-development
experience is not required: `tlda` is designed for collaborative work between
humans and AI coding agents, provided every change is verified against the real
application surface.

## Maintainer model and expectations

`tlda` is a **solo-maintained** open-source research software project. Issues
and pull requests are reviewed on a best-effort cadence alongside active
research and teaching. To keep review fast and respectful of maintainer time:

- **Open an issue first for architectural or UX changes.** Bug fixes,
  documentation fixes, and small self-contained improvements can go straight to
  a pull request; changes to defaults, layout, synchronization, visibility, or
  authority boundaries should be discussed in an issue first.
- **Keep pull requests small and focused.** One logical change per branch makes
  review and fast-forward integration straightforward.
- **Verify against the real surface.** Passing unit tests are necessary, not
  sufficient—for UI or document-pipeline changes, verify the real rendered
  behavior in the browser or CLI and note what you checked in the PR
  description.

## Development workflow

`tlda` uses a **linear trunk workflow** on `main`:

1. Fork the repository and create a short-lived feature branch from `main`:
   ```bash
   git checkout -b fix/my-change main
   ```
2. Install dependencies and initialize a local starter configuration:
   ```bash
   pnpm install --frozen-lockfile --ignore-scripts
   node cli/tlda.mjs config init
   pnpm rebuild
   pnpm run postinstall
   ```
   *(If you use `npm` instead of `pnpm`, see `.github/workflows/ci.yml` for the
   `_PACOTE_NO_PREPARE_` flag required by npm 10 for the prebuilt tldraw fork.)*
3. Make the smallest change that satisfies the issue, preserving unrelated code
   and existing user prose.
4. Rebase onto the latest `main` before opening or updating your pull request.
   Changes land on `main` by **fast-forward merge** (no merge commits and no
   cherry-picking onto `main`).

## Checks before opening a pull request

Run the local verification commands from the repository root:

```bash
git diff --check
npx tsc -p tsconfig.app.json --noEmit
npm run typecheck
npm run lint:guards
node scripts/check-server-imports.mjs
npm run check:licenses
npm run check:hygiene
```

For targeted unit tests:

```bash
node --test <path/to/your.test.mjs>
```

For a full production build:

```bash
NODE_OPTIONS=--max-old-space-size=6144 npm run build
```

## Public-hygiene and licensing rules

- **Zero private leaks:** Never commit personal filesystem paths
  (`/Users/<name>/`, `/home/<name>/`), private Tailscale hostnames
  (`*.ts.net` outside reserved placeholders such as `example-tailnet.ts.net`),
  API tokens, credentials, or private course/project names. Run
  `npm run check:hygiene` before pushing.
- **License compatibility:** `tlda` is licensed under the [MIT License](LICENSE)
  and uses the tldraw SDK under the tldraw license (documented in
  [`README.md`](README.md#third-party-licenses)). Any new runtime dependency
  must be MIT-compatible and pass `npm run check:licenses`.
- **AI-assisted contributions:** AI-assisted changes are welcome, but the human
  contributor submitting the PR is responsible for reading, understanding, and
  verifying every line of the diff.

## Reporting bugs and requesting features

- **Bug reports:** Use the
  [Bug report template](https://github.com/tlda-app/tlda/issues/new?template=bug_report.yml)
  with reproduction steps, environment details, and observed vs. expected
  behavior.
- **Feature requests:** Use the
  [Feature request template](https://github.com/tlda-app/tlda/issues/new?template=feature_request.yml)
  describing the scholarly or collaborative workflow problem you are trying to
  solve.
- **Security issues:** Please do not post credentials, private hostnames, or
  exploitable deployment details in public issues; report sensitive security
  concerns privately to the maintainer.

## Maintainer release checklist

Tagged releases (`vX.Y.Z`) are cut from a clean `main` branch by the maintainer:

1. Confirm CI (`.github/workflows/ci.yml`) is green on `main`.
2. Update `package.json` version and move items from `[Unreleased]` into a dated
   section in [`CHANGELOG.md`](CHANGELOG.md).
3. Run `./bin/release.sh vX.Y.Z --dry-run` to verify clean status, matching
   version, and `origin/main` alignment.
4. Cut and push the tag (`./bin/release.sh vX.Y.Z`), then verify the GitHub
   Release artifacts and the published GHCR `tlda-selfhost` image.
