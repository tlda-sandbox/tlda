/**
 * Clear, actionable errors when an external command (git-filter-repo for
 * project linking, Poppler for PDF, TeX Live / MacTeX for LaTeX, Quarto for
 * .qmd) is not installed on PATH. Markdown and HTML builds require only Node
 * and pnpm.
 */

const TOOLCHAINS = {
  'git-filter-repo': {
    need: 'Project linking requires git-filter-repo',
    suite: 'git-filter-repo',
    install: 'macOS: `brew install git-filter-repo`; Debian/Ubuntu: `apt install git-filter-repo`; or `pip install git-filter-repo`',
  },
  poppler: {
    need: 'PDF (.pdf) builds require Poppler',
    suite: 'Poppler',
    install: 'macOS: `brew install poppler`; Debian/Ubuntu: `apt install poppler-utils`',
  },
  quarto: {
    need: 'Quarto (.qmd) builds require Quarto',
    suite: 'Quarto',
    install: 'https://quarto.org/docs/get-started/ or macOS: `brew install --cask quarto`',
  },
  latex: {
    need: 'LaTeX (.tex) builds require a TeX distribution (TeX Live or MacTeX)',
    suite: 'TeX Live or MacTeX',
    install: 'macOS: `brew install --cask mactex-no-gui`; Debian/Ubuntu: `apt install texlive-latex-base texlive-latex-extra latexmk dvisvgm`',
  },
  dvisvgm: {
    need: 'LaTeX page rendering requires dvisvgm (included in TeX Live or MacTeX)',
    suite: 'TeX Live or MacTeX',
    install: 'macOS: `brew install --cask mactex-no-gui`; Debian/Ubuntu: `apt install dvisvgm`',
  },
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * True when a child-process error means `command` could not be found on PATH:
 * `ENOENT` from `execFile`/`spawn`, exit status 127 from POSIX `/bin/sh`, or a
 * shell "command: not found" line naming `command`. Does not match TeX errors
 * like `File 'foo.sty' not found` (exit status 1).
 */
export function isMissingCommandError(error, command = null) {
  if (!error) return false
  if (error.code === 'ENOENT' || error.code === 127) return true
  if (!command) return false
  const text = `${error.stderr || ''}\n${error.message || ''}`
  const pattern = new RegExp(`(?:^|[:\\s/])${escapeRegExp(command)}:\\s*(?:command )?not found\\b`, 'i')
  return pattern.test(text)
}

/**
 * Build a human-readable error naming the missing binary, the document format
 * or action that needs it, and how to install it. Deliberately omits the raw
 * `ENOENT` token from `.message` so CLI retry helpers do not treat a missing
 * dependency as a transient socket/file error.
 */
export function missingToolchainError(toolchain, command, cause = null) {
  const spec = TOOLCHAINS[toolchain] || TOOLCHAINS.latex
  const error = new Error(
    `${spec.need}, but "${command}" was not found on PATH. ` +
    `Install ${spec.suite} (${spec.install}) and retry.`,
    cause ? { cause } : undefined,
  )
  error.code = 'ENOENT'
  error.dependency = command
  return error
}
