# Release checks

`node bin/release-checks.mjs <commit>` tries the real app before a release and
prints what passed and what failed. Exit 0 means nothing blocks the release. It
never releases anything.

It sends the commit's source to the check machine through `qtm-run`, builds it
there as a release does, and runs `check.mjs`. Each run starts a private copy
of the server and message broker with empty data, listening on `127.0.0.1` only
(the run stops if anything else is open), and stops them when it ends.

| File | What it does |
|---|---|
| `setup.sh <folder>` | Installs Node, the broker, both browsers and WebKit's missing libraries in one folder, without root. Every run calls it, so a cleared `/dev/shm` rebuilds itself. |
| `run.sh` | Builds the commit, or reuses its build, and starts the checks. |
| `app-copy.mjs` | Starts and stops the private copy. |
| `people.mjs` | The made-up reader and agent, and what they send. |
| `reader.mjs` | Opens the page, scrolls it, and records every painted frame. |
| `speech.mjs` | Stands in for the microphone and the speech service: each word is a tone. |
| `writer.mjs` | Opens the source editor and types in it. |
| `chat-holds-still.mjs` | `chat`: nothing moves, goes blank or opens a gap while scrolled up. |
| `chat-does-what-you-ask.mjs` | `actions`: older messages, sending, switching and dragging. |
| `chat-stays-at-the-end.mjs` | `end`: at the bottom of a chat you stay there, and the down arrow takes you back. |
| `chat-cards-fold.mjs` | `cards`: cards in a chat fold and unfold when you press them, and stay as you left them. |
| `panels-stay-up.mjs` | `panels`: panels don't crash, and the message box doesn't flicker or vanish. |
| `panels-come-along.mjs` | `layout`: your panels are still there after a reload or after going to another document, and a first panel opens where you put it. |
| `links-and-previews.mjs` | `links`: links and the table of contents take you to the right place, and previews show the right thing and scroll. |
| `reading-holds-still.mjs` | `reading`: what you're reading stays put, and in its own typeface, while files change and rebuild; pages stay on screen as you scroll. |
| `paper-and-lean.mjs` | `lean`: a paper and its Lean stay lined up, the column moves only by hand, and what can be pressed works. |
| `old-versions.mjs` | `history`: any link to an old version opens it beside the paper, and its handle brings the two level. |
| `marks-stay-on-text.mjs` | `marks`: highlights, margin marks and sticky notes stay with their text when it moves, also when nobody was looking. |
| `settings-stay-put.mjs` | `settings`: text size, theme and how new chats start stay the way you left them, whatever another device does. |
| `dictation.mjs` | `voice`: what you say goes into the message you're writing, all of it, once and in order. |
| `agents-panel.mjs` | `agents`: the agents panel lists everybody, keeps its order, shows who was just active, and its form for starting an agent can be used. There and in a chat's filter, which is all a phone has, subagents fold under their parent. Names cut short are a known fault. |
| `scroll-under-pointer.mjs` | `scroll`: scrolling, pinching, a mouse's side buttons and fingers move what is under them, as far as they go. Runs in Chromium at every size, because the test WebKit can't be given fingers. |
| `page-openings.mjs` | `pages`: first opens from chat, index, project and app URLs, bare HTML and Classroom. Checks scrolling, buttons, homework editors and Run, slide navigation and paper links on a laptop. |
| `front-page.mjs` | `front`: chat, dictation and settings pass the same steps on the front page, the list of projects, as in a document. |
| `notebook.mjs` | `notebook`: a paper published as the notebook's static pages can be read, marked and scrolled, and its Lean behaves, as in tlda. |
| `classroom.mjs` | `classroom`: a student's marks stay on a homework page and a deck, which scroll and pinch as in tlda. Handing in and marking are not covered. |
| `no-writing-lost.mjs` | `writing`: a person and an agent edit one paper, and every word arrives. |
| `paper-documents.mjs` | `documents`: while somebody reads a paper, a part of it is added as a document by mistake, a real second document is added, its file is deleted, and both are taken off the list. The paper never leaves the screen or moves, and each edit to it still arrives. |
| `side-by-side.mjs` | `ribbon`: what two people have approved stands side by side, each changes only their own by hand, and a rebuild keeps both. In WebKit at both sizes. |
| `calls.mjs` | `calls`: two people call, go through three projects, one reloads, and one transcript has every word once under the right name. Also leaving by turning Voice and Video off, dictating during a call, choosing a camera, hiding your own picture, and the Video panel keeping its place. Nothing about a call shows but Voice, Video and the video itself. |
| `call-services.mjs` | A private LiveKit server, and a stand-in for the speech service that hears the tones. |
| `try.mjs` | Runs your own script instead of the checks; see below. |

Options: `--checks chat,actions,end,cards,panels,layout,links,reading,lean,history,marks,settings,voice,agents,scroll,pages,front,notebook,classroom,writing,documents,ribbon,calls`, `--screens laptop,ipad,iphone`,
`--settings changed,standard`, `--only <words in a step's name>`, `--runs N`,
`--together N`.
Recordings and screenshots of failures go to `.scratch/release-checks/`.

## Opening a page

Each cell names the check that exercises it. Chat means a link in the
front-page conversation. Plain pages are opened by pressing a bare link in
that same conversation. A dash means the route does not publish a whole
document of that kind.

| Page | Chat | Index | `?project` | `/docs/…/app/` | Plain `/docs/` | Classroom | Published notebook |
|---|---|---|---|---|---|---|---|
| Homework | pages | pages | pages | pages | pages | pages | — |
| Chapter | pages | pages | pages | pages | pages | pages | — |
| Deck | pages | pages | pages | pages | pages, scroll | classroom | — |
| Markdown | pages | pages | pages | pages | scroll | classroom | — |
| TeX paper | pages | pages | pages, links | pages | — | — | notebook |

The full app has pen and voice controls. Classroom has its own pen. Plain
HTML relies on the browser and Reveal for navigation. The homework comes
from the Quarto extension's example, with solutions stripped before building.
Its Run check uses the same WebR download as a reader's browser.

## Compare the shorter run with a full release

```sh
node bin/release-checks.mjs <candidate> --compare <last-verified-release>
node bin/release-checks.mjs <candidate> --affected <last-verified-release> --dry-run
```

The comparison runs the full suite once and lists failures the selection
would have missed. Only the full run can clear a release during evaluation.
The second command prints a plan. Omit `--dry-run` for a diagnostic run of
that selection. Both use the checks and app from the candidate commit.

The plan always includes chat, staying at the end and concurrent writing.
It covers the changed paths and direct importers on both revisions. An
unrecognized path or missing baseline selects the whole suite. Each decision
appears before submission. Manual screen, step or check filters are separate
from this comparison.

## How the marks check shares the workers

Each screen uses five independent app copies for drawing speed, a long
paper, an edited paper, notes and slides. Each document's edits stay in
order. The edited papers and notes start first under the normal worker
limit. Each screen reports the elapsed time from its first start through
its last finish, the time spent on each part and all 37 steps in order.
A missing part or repeated step blocks the run. A manual `--only` filter
still uses a single copy.

## Staging a custom check

The release command removes its local source archive when the job returns,
including on failure. If a custom launcher stages the checks itself, run its
upload and job under the same wrapper from the repository root.

```sh
bash bin/with-release-bundle.sh "$stage" "$commit" qtm-run --sync "$stage" \
  --remote-dir "$remote" -- bash run.sh "$root" "$commit"
```

Use a fresh staging directory containing the checks. The wrapper creates
`app.tar.gz` there and removes only that file. The remote build removes its
copy after extraction. A cached comparison leaves the next build's archive
alone.

## Run your own browser script

```sh
node bin/release-checks.mjs <commit> --try my-script.mjs \
  --project path/to/folder --root main.tex --screens laptop,ipad
```

The commit only has to be in this repository. `--project` is a folder holding
the deck or paper, and `--root` is the `.tex`, `.qmd` or `.md` file to open.
Files Git ignores are left out. Without `--project` you get a one-page document.
Each screen gets its own copy, with two made-up agents, `gardener` and
`beekeeper`. `examples/look.mjs` is a whole script; `examples/deck` and
`examples/paper` are projects to start from; the top of `try.mjs` lists what a
script is given.

Other people use the check machine. Send only made-up or already public work,
and no messages, keys or tokens.

## Limits

- WebKit on Linux is not Safari on an iPad. Its finger scrolling is imitated:
  touch events plus the same scroll distance, with no glide.
- Positions come from an IntersectionObserver, because reading them in an
  animation frame sees text before the list has corrected itself.
- A step marked `knownFault` prints on its own line and doesn't block. Remove
  the mark in the release that fixes it.
