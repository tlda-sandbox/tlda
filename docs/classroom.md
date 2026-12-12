# Classroom

> **Dated note, 2026-10-11.** This file was last revised seven weeks before that
> date and parts of it are stale. Skip, reading it quoted back at him: *"You're
> reading a stale design document."* Treat every claim below as a lead, not
> authority, and measure before relying on it.
>
> **Measured on 2026-10-11, against the deployed app:**
>
> - **The static book is universally available, and document roots are what
>   matter.** Skip's words. The app reads the published static tree; it does not
>   need a project to show a book.
> - **The app renders the course from static content.** Opened at the deployed
>   content root: title, author, contents, schedule and a figure all render.
> - **A student logged in as themselves does not work there.** The app calls
>   eight endpoints a static file server cannot answer — `classroom/me`,
>   `auth/me`, `projects/…`, `log`, `livekit/config`, `playback/stream` and two
>   more. It degrades to the public view rather than failing.
> - **Membership comes from the book spec, not `_quarto.yml`.** `generate-index.py
>   --book-spec` reported 24 members while the published `tlda-manifest.json`
>   listed 26 pages. Editing `_quarto.yml` to change membership does nothing.
> - **The document name is not a secret and never was the access problem.** A 401
>   on a named project means the token resolved to nobody, not that the name was
>   wrong.
> - **The published site tells you WHAT IS IN the class, not what the content
>   currently says.** Skip, 2026-10-11, after telling me to look at the website:
>   *"That content is not the current… is not the up to date content."* The site
>   is the authority for membership and ordering; the per-item projects hold the
>   current text. Do not read a published chapter and call it his latest.
> - **The published site is a RECORD OF WHAT HAS GONE OUT.** Skip, 2026-10-11:
>   *"the assignments… that is a record of what has gone out. The book — that is
>   a record."* A page on the site is evidence a thing was published to students,
>   not evidence of its present state, and it must not be edited to make
>   something build.
> - **But a declared entry is not proof it went out.** `_quarto.yml` listed
>   `homework/homework-sample-size-coverage.qmd`; its source exists in four
>   files; the page never rendered and the published list carried it anyway.
>   Skip: *"That homework never existed."* So the book config can declare a draft
>   that was never assigned, the manifest will list it, and nothing will build
>   it. **Check whether a declared thing ever shipped before treating its entry
>   as history.**
>
> **Past and future are different in kind.** Skip, 2026-10-11: *"The things that
> have happened already have happened. Everything in the schedule that has not
> happened already is"* — provisional. So:
>
> - a **past** session is a record: it went out, it is fixed, do not edit it to
>   make tooling pass;
> - a **future** session is a plan: it may name content that is not written yet,
>   and that is the NORMAL state, not a broken reference.
>
> **Consequence for tooling:** refusing to publish because a scheduled future
> item has no rendered page is wrong — of course it has none, it has not
> happened. The published manifest lists what EXISTS; the schedule may point at
> what does not exist yet. Two lists, different jobs.

> **The schedule, as Skip designed it on 2026-10-11.** This supersedes the
> "## The schedule" section below:
>
> - **Dates are a list. Content is a list. They are separate lists, zipped
>   together.** His words: *"Dates are a list. Content is a list. They are
>   separate fucking lists, and they get zipped together."*
> - **Cancelling a class inserts a cancellation into the CONTENT list.** The
>   dates never move. *"The dates are the dates. If you cancel a class, you
>   insert a cancellation in the content list."*
> - **A content entry is a primary plus related items.** *"primary will usually
>   be a deck, and then related can be a related chapter or a separate reading."*
> - **A deck belongs to a session because he said so, never because a file sits
>   beside a chapter.** The old `with_slides()` derivation attached a deck
>   whenever `decks/<stem>-slides.qmd` existed next to a linked chapter — which
>   meant reorganising the book rewrote the record of what he taught. That
>   function is deleted.
>
> Built and byte-identical on his index page; `with_slides` and `CHAPTER_LINK`
> are gone, `primary` and `cancellation` are in.

> Six wrong conclusions were reached in one night by inferring this file's model
> from greps and stale comments. Measure the surface.

Classroom is a separate application sharing components with tlda, with its own
frontend, viewer and backend. Testing is the writing environment; preview mirrors
course content. Pic provides the classroom submission and synchronization backend.
It stores submitted files and their identifying metadata; it does not build or
edit course documents or serve public course content.

## Course content and posting

Homework, decks and the rest of the public course content are posted to the course
website by the course publisher. The course repository's root `HOW-I-POST.md`
documents that operation. Editing and preview builds do not publish the website.

The published site records issued material. Current source belongs to each item's
existing bound project checkout. A future schedule entry may refer to unfinished
material; it does not establish that a page has been issued.

### Course agents write course source only in the course checkout

An agent belongs to the course when its project is the server's configured
`primaryBook` or a project under it in the Agents filter's book hierarchy. Such
an agent's file-writing tools (Edit, Write, MultiEdit, NotebookEdit and the
other harnesses' equivalents) are refused on any `.qmd` path outside the course
checkout, the primary book's linked checkout on that machine, which holds the
items' `_projects/<item>` worktrees. A new item starts with
`tlda classroom new <deck|chapter|homework> <name>`. Agents outside the course
are unaffected.

The server decides membership and sends each daemon its agents' rows
(`sync-course-lock`) when the daemon connects and when an agent is minted, logs
in or is re-routed, a binding is registered, or a project changes. The daemon
writes one file per agent identity under `~/.config/tlda/course-lock/`, and the
interaction-mode hook (`bin/agent-mode-hook.mjs`) reads it on every tool call
without a network request (`shared/course-lock.mjs`). Only an agent whose file
says it belongs to the course is refused; a missing or unreadable file refuses
nothing, so a sync that has not arrived cannot stop every agent working. Shell
commands are not checked: what a shell string writes cannot be decided from the
string.

## Submissions and marking

The student's plugin builds the markable page before submission. Pic receives the
submitted files and metadata; server-side rendering is not part of that contract.
That contract does not require assignment registration to store a submitted file.

The current archive receiver in `server/routes/classroom.mjs` still looks up an
assignment row, stores an accepted snapshot in a project-shaped record and
materializes files for export. Those legacy implementation details do not
establish the registration-free contract or make pic a build host.

## Access and verification

Shared bearer admission is separate from classroom identity and membership.
Configured shared bearers resolve to the same operator identity; per-person
classroom credentials determine classroom membership.

Source inspection and route tests establish implementation details. A working
submission, marking and handback workflow must be checked through the classroom
frontend with real course material; this document does not certify that workflow.
