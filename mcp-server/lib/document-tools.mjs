// Tool contracts shared by the local and hosted document readers.
const passagePreview = !!process.env.VITE_TLDA_PROVENANCE_PROJECT
export const SOURCE_TOOL = {
      name: 'ref',
      mutates: 'no',
      description: 'Read a tlda project\'s source (read-only) — project- and version-aware. Resolves the project name to a source file and reads a paginated line window (default 400 lines). Pass `version` (a git hash) to read a past version from the project\'s snapshot history, which also returns the chat link that opens that version beside the paper, e.g. [Before submission](/?project=<p>&history=<hash>) (`<hash>` can also be a Git tag in the paper\'s checkout, even on a commit made only to compare with, which the paper never was), or `sourceRevision` to pin a source commit in the owning checkout. These selectors are mutually exclusive; omit both for current synchronized source. Pass `ref` (a label/theorem number like "thm:main" or "2.1") to jump straight to that location; a compiled ref also returns the chat link that takes a reader to the item in the paper, e.g. [Proposition S7.1](/?project=<p>&item=prop:permutation). Header reports the window + total lines, with a hint to page. For annotations use annotations.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman").' },
          whole: { type: 'string', enum: ['file', 'paper'], description: 'Complete UTF-8 text with byte count and SHA-256. Supply file and a full 40-digit sourceRevision, without a range. paper expands literal TeX inputs in reading order at that revision. No partial results (4 MiB limit).' },
          file: { type: 'string', description: 'Project-relative source file. With ref, restrict the declaration to this file. Use .tlda/voice-transcript.md for the shared live Voice transcript (defaults to the latest lines, no Git history).' },
          startLine: { type: 'number', description: '1-based start line for a plain read (optional).' },
          endLine: { type: 'number', description: 'Explicit end line (optional; otherwise a window of `lines` is read).' },
          lines: { type: 'number', description: 'Window height: how many lines to read (default 400 for a plain read, 80 for a ref).' },
          version: { type: 'string', description: 'Project snapshot-history Git hash, such as the version recorded by a build (optional; excludes sourceRevision).' },
          sourceRevision: { type: 'string', description: 'Source Git commit in the owning checkout, distinct from a build/history version (optional; excludes version).' },
          target: { type: 'string', description: passagePreview
            ? 'Select an exact compiled target by its texBase for a label lookup or a passage history read.'
            : 'With ref, select an exact compiled target by its texBase, for labels defined in multiple targets.' },
          ref: { type: 'string', description: 'Label or theorem number to jump to, e.g. "thm:main" or "2.1" (optional).' },
          include: { type: 'string', enum: passagePreview ? ['location', 'source', 'provenance'] : ['location', 'source'],
            description: 'For a ref lookup, return its location or surrounding source. In a location, page and localPage use target-local numbering. viewerPage requires verified target counts from the same build. A pinned label can have a source line with compiledPageStatus unavailable. Defaults to source.' +
              (passagePreview ? ' In the selected preview only, provenance reads passage history, unverified marks and agent section locks by ref, or by target, file and startLine. Lines are inclusive and UTF-8 byte offsets are zero-based with an exclusive end.' : '') },
          before: { type: 'number', description: 'With `ref`: how many lines above the anchor to start (default 3).' },
        },
        required: ['project'],
      },
    };
export const TEX_OUTLINE_TOOL = {
  name: 'tex_outline',
  mutates: 'conditional',
  description: 'Open a source file as an outline of its headings, paragraph leads, sentences and clauses. Drafts under scratch/ open directly from the linked checkout, including uncommitted changes. Scratch drafts and all Markdown and Quarto outlines are read-only. For other .tex files, use output to save a revision-pinned draft, edit that file, then preview or commit with draft set to its path. A .locked line accepts structural moves. Remove .locked to edit its text. A stale commit returns 409. To share the outline, link /?project=PROJECT&outline=FILE (optional &section= and &depth=).',
  inputSchema: { type: 'object', required: ['action'], properties: {
    action: { type: 'string', enum: ['open', 'preview', 'commit'] },
    project: { type: 'string', description: 'Project to open; recorded in the draft.' },
    file: { type: 'string', description: 'Project-relative .tex, .md or .qmd path, such as revision/sections/introduction.tex or scratch/draft.md.' },
    section: { type: 'string', description: 'Exact heading title, label, or 1-based section index. Omit for the whole file.' },
    depth: { type: 'integer', minimum: 1, maximum: 5, description: '1 headings, 2 named blocks, 3 paragraph leads, 4 sentences, displays and footnotes, 5 nested prose clauses. Defaults to 4 for a section or .md file, 3 for a whole .tex or .qmd file.' },
    lock: { type: 'string', enum: ['moves', 'none'], description: 'Existing lines default to moves-only.' },
    draft: { type: 'string', description: 'Local outline file to preview or commit.' },
    markdown: { type: 'string', description: 'Complete draft including frontmatter, as an alternative to a file path.' },
    allowLockedEdit: { type: 'boolean', description: 'Explicitly allow text edits on lines still marked .locked.' },
    restoredProse: {
      type: 'object', additionalProperties: false, required: ['project', 'revision', 'file', 'from', 'to'],
      description: 'Optional on commit. Cite one exact passage from already accepted human-authored source. Offsets count UTF-16 units in the LF-normalized original.',
      properties: {
        project: { type: 'string' },
        revision: { type: 'string', pattern: '^[0-9a-f]{40}$' },
        file: { type: 'string' },
        from: { type: 'integer', minimum: 0 },
        to: { type: 'integer', minimum: 1 },
      },
    },
  } },
}
export const READING_CAPTURE_TOOL = {
  name: 'reading_capture',
  mutates: 'no',
  description: 'A read-only capture of one paper page as its reader has it beside its Paper ⇄ Lean column, as Markdown: the build (version, source revision, input), each item on the page with its Lean blocks and check status (record sha against source sha), the column section exactly as served (with its ?v=) and the definitions its links open, the TeX lines the page typesets at that build, and links back (/?project=<p>&page=<n> and each item\'s place in the paper). Says at the top when the reader holds another section version than the current build; pass the reader\'s build hash as version to list what changed since. Use output to save it as a file to hand a collaborator.',
  inputSchema: { type: 'object', required: ['project', 'page'], properties: {
    project: { type: 'string', description: 'Paper project name.' },
    page: { type: 'integer', minimum: 1, description: 'Paper page, numbered within its TeX target.' },
    version: { type: 'string', description: 'What the reader holds: the column section\'s ?v= (12 hex), or the reader\'s build hash (7+ hex, as project_version lists). Omitted, the version on the column shape of the project\'s canvas is used.' },
    target: { type: 'string', description: 'TeX target (texBase), when the paper has more than one; the first by default.' },
  } },
}
export const LIBRARY_CAPTURE_TOOL = {
  name: 'library_capture',
  mutates: 'yes',
  description: 'Save selected canvas shapes, a frame, or a clipped document/PDF+ink region to the project Library as an immutable versioned SVG snapshot (with a native editable envelope when native tldraw objects exist), or list/read saved captures. Returns copyable Markdown and chat references (`libraryLink`, `markdownReference`, `chatReference`), asset path, editability, and versioned provenance. Re-saving from a reopened or parent itemId creates v<N+1> without altering any earlier saved version or pasted reference.',
  inputSchema: {
    type: 'object',
    required: ['project'],
    properties: {
      project: { type: 'string', description: 'Project name.' },
      action: { type: 'string', enum: ['capture', 'list', 'read'], description: 'capture (default): save a new immutable versioned capture; list: list saved captures; read: fetch one capture and its native editable envelope.' },
      title: { type: 'string', description: 'Human-readable title for the Library entry.' },
      shapeIds: { type: 'array', items: { type: 'string' }, description: 'Canvas shape IDs to capture (frames/groups include descendants).' },
      frameId: { type: 'string', description: 'Canvas frame ID to capture (strictly clipped to frame bounds).' },
      region: {
        type: 'object',
        description: 'Explicit canvas region { x, y, w, h } to capture (strictly clipped; composites any overlapping svg-page document backdrop + overlaid ink).',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          w: { type: 'number' },
          h: { type: 'number' },
        },
        required: ['x', 'y', 'w', 'h'],
      },
      page: { type: 'integer', minimum: 1, description: 'Optional 1-based document page number to resolve an svg-page backdrop for region capture.' },
      libraryFile: { type: 'string', description: 'Optional project-relative Library Markdown file (defaults to existing library.md / *.library.md or creates library.md).' },
      parentId: { type: 'string', description: 'Optional earlier capture itemId to version from (creates v<N+1> leaving parent untouched).' },
      itemId: { type: 'string', description: 'Capture itemId to inspect (required when action is "read").' },
      targetFile: { type: 'string', description: 'Optional document path to compute a relative Markdown image reference for.' },
      background: { type: 'string', description: 'Optional SVG background color (default "transparent").' },
    },
  },
}
export const VIEW_TOOL = {
      name: 'view',
      mutates: 'conditional',
      description: 'Agent-focused view of one tlda document or local file artifact (.tex, .pdf, .svg, or raster image). For tlda projects, returns a preparation receipt promptly; the completion in chat carries the exact captured images, text, artifact identity and document revision/build. No repeat call is needed. Papers (TeX): outline: true answers "how long is this?" at once, with the printed page count, the pages each section takes and the address of the PDF; pages: "3-4" shows printed pages. tlda compiles that PDF, so do not build one or count pages yourself. Quarto and other web pages: outline: true gives the words and reading minutes of the page and each section. Decks: select exactly one of range/title/slideId (or pass overview: true or outline: true for synchronous text without launching a browser); optional fragments, resolution, file, version (a recorded build), depth (1..5 with outline: true) and annotations (draw the canvas marks over the slides). Reveal slides have a 1000px base height and stretch downward as needed without vertical clipping. Chapters: select exactly one of lines or heading; optional file and state. Chapter state selects existing tab, figure button, callout or explanation-hover controls inside that section; available labels, callout ids, hover indexes and observed state accompany the completed view. Omit state for the initial view. Local files: pass `path` (and optional `pages`, `dpi`, `background`, `stage1Only`, `includeSource`, `archive`) to preview a `.tex`, `.pdf`, `.svg`, or raster file synchronously as Markdown + PNG assets.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Document project name (omit when previewing a local file via `path`).' },
          // Local file artifact preview selectors (shares bundle format with `tlda preview` and `paper-export`)
          path: { type: 'string', description: 'Local `.tex`, `.pdf`, `.svg`, or raster file path on the MCP machine to preview as Markdown + PNG assets.' },
          pages: { type: 'string', description: 'Papers (with project): printed pages to show, up to 12, e.g. "3" or "1-3,5". Local PDF preview (with path): the same.' },
          dpi: { type: 'integer', minimum: 36, maximum: 600, description: 'Local file preview: rasterization DPI (default 150).' },
          background: { type: 'string', description: 'Local SVG/image preview: background color or "transparent" (default "#ffffff").' },
          stage1Only: { type: 'boolean', description: 'Local `.tex` preview: emit only Stage 1 flattened.tex + macros.tex + source-map.json.' },
          includeSource: { type: 'boolean', description: 'Local file preview: copy untouched canonical sources under `source/`.' },
          archive: { type: 'string', description: 'Local file preview: optional `.zip` output path packaging the export bundle.' },
          outDir: { type: 'string', description: 'Local file preview: optional explicit bundle output directory.' },
          // Deck selectors
          range: { type: 'string', description: 'Decks: 1-based slide selection, e.g. "2-4" or "1-3,5".' },
          title: { type: 'string', description: 'Decks: exact slide title (must match uniquely).' },
          slideId: { type: 'string', description: 'Decks: exact nonempty slide section id (must match uniquely).' },
          fragments: { type: 'string', description: 'Decks: 1-based frame selection within each slide, e.g. "1-2"; omit for all states.' },
          resolution: { type: 'string', description: 'Decks: capture resolution, "full" (default) or "half".' },
          version: { type: 'string', description: 'Decks: a recorded build to capture instead of the current one, by the hash project_version lists (7+ hex), e.g. the build taught from in class. Its figures are still served live.' },
          annotations: {
            description: 'Decks: draw the marks people made on the deck over the captured slides, where they were drawn. true for every kind, or a list of kinds: "pen", "highlight", "arrow", "geo", "text", "line", "note". The completion lists the marks drawn per slide.',
            anyOf: [
              { type: 'boolean' },
              { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: ['pen', 'highlight', 'arrow', 'geo', 'text', 'line', 'note'] } },
            ],
          },
          overview: { type: 'boolean', description: 'Decks: return the lightweight slide index (numbers, titles, ids, fragment counts/refs, source lines, prepared capture refs) synchronously without launching a browser.' },
          outline: { type: 'boolean', description: 'Papers: return the printed length of the document and of each section, with the PDF address. Web pages: return the words and reading minutes of each section. Decks: return the multi-resolution outline synchronously without launching a browser (sections, slide titles, beats, .r-stack frames, non-bullet block annotations, and library/locked flags).' },
          depth: { type: 'integer', minimum: 1, maximum: 5, description: 'Decks (with outline: true): outline depth 1..5 (1: sections, 2: slide titles, 3: main beats [default], 4: sub-bullets, 5: full slide + speaker notes).' },
          showIds: { type: 'boolean', description: 'Decks (with outline: true): give the editable outline, every line ending in the stable id of its section, slide ({#slide-id}) or beat ({#slide-id:n}, sub-bullets {#slide-id:n:m}); ids name source blocks for structural revision.' },
          // Chapter selection
          lines: { type: 'string', description: 'Chapters: source-line window, "120" or "120-186"; selects the overlapping rendered source blocks. Unmapped lines refuse explicitly.' },
          heading: { type: 'string', description: 'Chapters: exact heading text; selects that section.' },
          state: {
            type: 'object', additionalProperties: false,
            description: 'Chapters only: explicit native controls within the selected section. Omit for the initial view. Missing or ambiguous controls refuse with available choices.',
            properties: {
              tab: { type: 'string', description: 'Exact visible tab label, e.g. Solution within You Give It a Shot.' },
              button: { type: 'string', description: 'Exact visible figure-step button label, e.g. Barbells.' },
              openCallouts: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' }, description: 'Existing collapse ids from this section\'s reader output; open those callouts.' },
              hover: { type: 'integer', minimum: 1, description: '1-based visible explanation-marker index from this section\'s reader output; capture its visible tooltip.' },
            },
          },
          // Shared
          file: { type: 'string', description: 'The page to view when the project holds more than one (papers: the TeX file, e.g. supplement.tex; web pages: the page or its source; decks: the deck file; chapters: the HTML page file).' },
          deckFile: { type: 'string', description: 'Decks: deck file, when the project holds more than one eligible deck.' },
          human: { type: 'string', description: 'Decks are captured in a small hidden frame in a person\'s open viewer. Name that person here (friendly name or fleet ID, e.g. "skip"); the capture then fails if they have no active browser connection. Omitted, the person this agent most recently spoke to is tried first, then any other person with the app open; only when no viewer can take the capture is it drawn by the headless capture instead, which the completion says.' },
        },
        required: [],
      },
    };
export const REHEARSE_TOOL = {
      name: 'rehearse',
      mutates: 'yes',
      description: 'Rehearse a Reveal deck at the podium, one frame at a time. start returns slide 1, frame 1 as you would see it presenting: the rendered image, its visible text and the targets on screen (columns, revealed fragments, display equations, figures or their panels). You never see the source, the speaker notes, or a later slide or frame. On frame > 1, step returns both the previous frame image and the current frame image so you see the exact click delta. Each step records what you say aloud on the current frame and what you point at, then returns the next frame. Speak only from what the slides so far have shown: never invent spoken narrative transitions to bridge silent visual jumps, and do not supply a definition, explanation or reading of a plot that the slides have not given; flag ⚠ whenever a single click makes more than one uncoupled visual change in a plot or advances picture and math without visible words or a .step-cue supporting what changed. Leaving a slide\'s last frame is refused until every target on the slide was pointed at, dismissed with a reason, or flagged. The last step files a folded rehearsal document, rehearsals/<rehearsalId>.md in the project, which attend later replays.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'step', 'status', 'finish'], description: 'start a rehearsal, step to the next frame, status of the current frame, or finish (idempotent; files the document).' },
          project: { type: 'string', description: 'start: the deck project.' },
          file: { type: 'string', description: 'start: the deck file, when the project holds more than one deck.' },
          deckFile: { type: 'string', description: 'start: alias of file.' },
          version: { type: 'string', description: 'start: a recorded build to rehearse instead of the current one (the hash project_version lists).' },
          range: { type: 'string', description: 'start: 1-based slides to rehearse, e.g. "1-12"; default the whole deck.' },
          resolution: { type: 'string', enum: ['half', 'full'], description: 'start: capture resolution, "half" (default) or "full".' },
          human: { type: 'string', description: 'start: whose open viewer takes the captures, as in view.' },
          fileToProject: { type: 'boolean', description: 'start: file the rehearsal document into the project (default true); false writes it on this box only.' },
          rehearsalId: { type: 'string', description: 'step, status, finish: the id start returned.' },
          say: { type: 'string', description: 'step: the words you say aloud on this frame, as spoken at the podium.' },
          point: { type: 'array', items: { type: 'string' }, description: 'step: target ids you point at while saying them.' },
          dismiss: {
            type: 'array',
            description: 'step: targets you deliberately pass over, grouped with the reason, e.g. { targets: ["s4-fig-1-panel-2", "s4-fig-1-panel-3"], why: "3x3 grid: margins and diagonal cover the interior cells" }.',
            items: { type: 'object', properties: { targets: { type: 'array', items: { type: 'string' } }, why: { type: 'string' } }, required: ['targets', 'why'] },
          },
          flag: {
            type: 'array',
            description: 'step: ⚠ defects seen on this frame, each a string or { target, issue }. Flagging a target accounts for it.',
            items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { target: { type: 'string' }, issue: { type: 'string' } }, required: ['issue'] }] },
          },
          abort: { type: 'boolean', description: 'finish: file what was walked even though slides remain.' },
        },
        required: ['action'],
      },
    };
export const ATTEND_TOOL = {
      name: 'attend',
      mutates: 'yes',
      description: 'Attend a recorded rehearsal, beat by beat, as an audience member watching a recorded lecture. Each beat shows the rendered frame, its visible text and what the presenter said, pointed at, passed over and flagged; later beats stay hidden. On an ordinary beat pass, or raise a hand with question when the presenter uses a symbol or term not introduced so far, refers to a plot mark nobody keyed, says something the slide does not support, or a reveal does not match its prompt. On a question-prompt beat an answer is required before the next reveal, in your own words (for "why is this true?", point at the step and name the reason). Respond from what the rehearsal has shown, not from what you already know. The last beat merges your responses into the rehearsal document.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'step', 'status', 'finish'], description: 'start attending, step to the next beat, status of the current beat, or finish (idempotent; merges into the document).' },
          rehearsalId: { type: 'string', description: 'start: the rehearsal to attend.' },
          attendee: { type: 'string', description: 'start: your name as an attendee (default: this agent).' },
          attendanceId: { type: 'string', description: 'step, status, finish: the id start returned.' },
          pass: { type: 'boolean', description: 'step: keep watching with nothing to say (not accepted on a question prompt).' },
          answer: { type: 'string', description: 'step: your answer at a question prompt.' },
          question: { type: 'string', description: 'step: a hand raised on this beat.' },
          flag: { type: 'string', description: 'step: a defect noticed on this beat.' },
          abort: { type: 'boolean', description: 'finish: merge what was watched even though beats remain.' },
        },
        required: ['action'],
      },
    };
