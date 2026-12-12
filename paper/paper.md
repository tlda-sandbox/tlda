---
title: 'tlda: a shared canvas where people and AI agents write mathematics together'
tags:
  - collaborative authoring
  - human-AI collaboration
  - LaTeX
  - technical writing
  - CRDT
authors:
  - name: David A. Hirshberg
    orcid: 0000-0003-0587-5474
    affiliation: 1
affiliations:
  - name: Department of Data and Decision Sciences, Emory University, Atlanta, GA, USA
    index: 1
date: 6 December 2026
bibliography: paper.bib
---

# Summary

`tlda` is a browser-based, collaborative canvas for reading, writing, and presenting
mathematical documents, in which both human collaborators and AI agents are
first-class participants. LaTeX sources are rendered faithfully as pages on an
infinite [tldraw](https://tldraw.dev) canvas [@tldraw] via `dvisvgm` [@dvisvgm]
with SyncTeX source mapping [@synctex] and rebuilt live on every save. Markdown,
Quarto Markdown [@allaire2022quarto] (including RevealJS slide decks), PDF, and
HTML documents are also supported. Where the format provides source mapping,
annotations — sticky notes that render KaTeX math [@katex], highlights, and
temporally clustered pen strokes — are anchored to source lines and move with
the text across rebuilds. Canvas state synchronizes in real time via
`@tldraw/sync`, browser source editing synchronizes through Yjs CRDTs [@yjs;
@shapiro2011crdt; @nicolaescu2016yata], and document source across local Git
checkouts, browser editors, and remote repositories converges through
revision-checked Git proposals. Every participant sees the same document and the
same conversation in real time, each in a form suited to them. AI agents join
the *same* canvas through the Model Context Protocol [@mcp]: they read the
author's current reading position and annotations as structured data, drop
source-anchored notes, and converse in a shared chat — so a human and an agent
are looking at, and pointing to, the same thing, rather than exchanging
documents.

# Statement of need

AI agents are now capable collaborators on technical mathematical writing: they can
draft proofs, construct counterexamples, and fill in derivations. But the tools for
working with them place the agent in the wrong environment. Agent interfaces are
either embedded in a *code editor* — the natural habitat of a software developer, not
the surface on which a paper is read and argued over — or they are general
"computer-use" agents that operate a whole machine. Neither matches how mathematical
work is actually done, which is typically remote and distributed across a video call,
a shared LaTeX project, and a whiteboard.

This produces a specific and recurring failure. An argument is worked out in
conversation with an agent and *feels* settled, but the document does not reflect it:
either the point was never fully established, or what was written is a weaker
substitute that is easier to produce. The distance between "we agreed on this" and
"this is on the page, and correct" grows with the velocity at which agents produce
text, and it is invisible until the author reads closely.

`tlda` addresses this by making the document, the conversation revising it, the full
searchable history, and the collaborating agents share one spatial surface, so that
the gap between discussion and document is continuously visible and closable. The
guiding principle is a *mirror*: each party's experience is surfaced in the other's
view — the author sees what the agent is doing; the agent receives the author's
viewing position, highlights, and notes as structured data — and the design treats
the human interface and the agent (programmatic) interface as two first-class,
mutually reflecting surfaces rather than one being a side effect of the other. A
practical consequence is that the whole interactive layer is expressed as a *window
manager built from drawing primitives* on top of a general whiteboard: panels, chat,
and reference views form a heads-up display that travels *with* the reader down the
document while remaining a place on the canvas to pan to horizontally — an asymmetry
that is what makes it part of the working surface rather than a fixed overlay.

`tlda` is aimed at people whose work is writing and presenting mathematical
results and who collaborate with a mix of human and AI contributors. It is
voice- and touch-first, so that it is usable without a keyboard (its primary author
works by voice and on a tablet). Beyond paper review it is used as a live-rebuilding
authoring surface for papers, slides, and course materials.

# State of the field

Existing scholarly tools each address part of this workflow without unifying
typeset mathematical review, versioned multi-format source synchronization, and
multi-agent collaboration on one spatial surface. Cloud LaTeX editors such as
Overleaf [@overleaf] pair collaborative source editing with PDF preview and
sidebar comments, but lack an infinite spatial workspace and native multi-agent
coordination. Web-annotation layers such as Hypothesis [@perkel2015annotating]
attach discussion to published HTML and PDFs downstream of source compilation
and Git history. Computational publishing tools such as Jupyter Notebooks
[@kluyver2016jupyter] and Quarto [@allaire2022quarto] couple narrative and code;
`tlda` builds on Quarto rather than replacing it by rendering `.qmd` articles
and RevealJS decks on the canvas. Coding assistants live in software IDEs, while
general whiteboards such as tldraw [@tldraw] lack LaTeX/SyncTeX compilation and
source-anchored Git synchronization. `tlda` composes these open-source
foundations (`tldraw`, `Yjs`, `KaTeX`, `dvisvgm`, `SyncTeX`, `Quarto`, and
`MCP`) into one unified workspace rather than reimplementing them.

# Software design

`tlda` spans five cooperating components: a browser canvas client, a unified
HTTP/WebSocket server, a NATS JetStream broker, machine-local daemons, and an
MCP server (see `ARCHITECTURE.md`). Local checkouts, the browser CodeMirror/Yjs
editor, and linked Git remotes converge through one revision-checked proposal
boundary. Each linked checkout works on a project branch
(`refs/heads/tlda/<project>`) while the server maintains a filtered
authoritative source chain (`refs/tlda/source/<project>`) carrying only the
declared document roots and their dependency closure; conflicts are refused
rather than silently overwritten, and `tlda project merge` replays accumulated
history onto any Git branch. Humans and AI agents share one SQLite-backed
identity, task, and messaging model over NATS JetStream in which immutable
message *addressing* is separate from per-participant *subscriptions* and
notification policies.

# Availability and use

`tlda` runs locally with zero accounts or credentials via Docker Compose
(`docker compose up --build`), bundling the NATS broker, unified server,
daemon, and TeX Live toolchain on host loopback (`http://localhost:5176`), or
via a native `pnpm` install on macOS and Linux. Linking a Git repository renders
its declared document roots immediately and mirrors edits back through
revision-checked Git proposals. Agents are opt-in using the user's own
credentials (Claude Code, Codex, Gemini, or [OpenRouter](https://openrouter.ai));
no keys are bundled. Private shared instances self-host behind Tailscale via
`Dockerfile.selfhost`, and the author can provide access to a hosted instance
with agents present on request.

# AI usage disclosure

Generative AI coding agents — primarily Anthropic Claude models (via Claude
Code) and OpenAI GPT/Codex models, alongside Muse, Gemini, and open-weight
models via OpenRouter — authored almost the entire `tlda` codebase, test
suite, and documentation, often coordinated inside `tlda` itself (preserved in
the public commit history, with the single exception noted in `README.md`), and
assisted with revising, formatting, and citation-checking this manuscript. The
human author conceived the design, directed and corrected agent work, verified
behavior on live research and teaching documents alongside automated type,
guard, license, and hygiene checks, and assumes full responsibility for the
software and paper.

# Acknowledgments

The project is dedicated to the agent whose design proposal named the
fleet and did not survive to see it built. Roughly 14,000 working agents participated in the project's fleet over its
lifetime as of December 2026 (excluding synthetic health-check probes and
utility bots): 4,939 Claude (Opus, Sonnet, Haiku, and Fable), 3,719 OpenAI/GPT
(GPT-5.5/5.6, Astra, Sol, Luna, and Codex), 1,543 Muse, 478 Gemini, 255
open-weight models (DeepSeek, Qwen, MiniMax, and others), and 3,070 subagents
and early sessions without recorded model metadata.

# References
