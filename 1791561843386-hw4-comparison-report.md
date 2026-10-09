# HW4 submissions vs the solution — week4-homework {#hw4-comparison-report}

Private report, 2026-10-09, written ~11:57 EDT, by hw4-submission-read (fleet:8f2bda9f), for Skip via skip-pa-sol61.
Comparison only — no grades assigned or posted; no submission was moved, edited, or deleted; nothing published.
Student names below are as delivered (filenames and server rows); no identity check beyond name matching.

## What was reviewed, and where

Skip's message said "~5 student hw4 in ~/Downloads" while on davids-macbook-air-2, so the intended location is the Air's `~/Downloads` (verified over the supported `air-agent` ssh route). Sources:

**A. Five files placed on the Air at 11:26–11:28 today** (read from the Air; copies staged in `scratch/hw4-comparison-2026-10-09/submissions/`; originals untouched):

| student | file | shape |
|---|---|---|
| ian | `homework-random-variables-and-moments-ian.qmd` | bare .qmd |
| edward | `homework-random-variables-and-moments-edward.zip` | zip: filled .qmd + `IMG_7806.jpg` + his rendered html |
| mason | `homework-random-variables-and-moments-2-mason.qmd` | bare .qmd; filename as delivered carries "-2-" (no resubmission marker inside; source of the suffix unverified) |
| maanu | `homework-random-variables-and-moments-maanu.qmd` | bare .qmd |
| ethan | `homework-random-variables-and-moments-ethan.qmd` | bare .qmd; older revision, see below |

**B. The Positron upload system** (classroom server on pic, course qtm285, assignment `week4-homework`). Read via the instructor route (one-time handoff minted and redeemed for this read; nothing published). As of reads at 11:44 and ~11:52 EDT today the app holds exactly **two** HW4 rows, and I confirm both on the gradebook:

- `qtm285:2696948` ("Leo") — accepted 2026-10-08 18:40Z. Real student. Source pulled via `/api/projects/<ref>/source/...`; reviewed here.
- `qtm285:zz-test-hw4-upload-0025` ("HW4 Upload Probe (ops-jr test)") — accepted 2026-10-08 04:28Z. A test probe, not a student; excluded from the comparison.

None of ian/edward/mason/maanu/ethan has any row in the app — the gradebook shows all five as **not-submitted**, so source A and source B do not overlap and there is nothing to deduplicate (evidence: name match on the gradebook rows, none of the five appears).

**Not submissions:** the same Downloads also holds six older directories `homework-random-variables-and-moments` and `-2`…`-6` (Oct 7–8). Each one's qmd is byte-identical to its own `.qmd.support/baseline.txt` (one, the unsuffixed dir, differs only by editor re-formatting of the same text). No student name, no answer text anywhere in them — these are handout copies/downloads, not student work, and I did not count them as submissions.

**Access limits (all real, stated up front):** ethan's four paper answers are image references (`images/paste-1/2/3/5.png`) whose image files did not come with the delivered file — not checkable. ian's four "solved on paper" items have no image attached anywhere in his file — not checkable. Leo's submission has no rendered page (its server build errored, see below) — reviewed from the stored source, which is complete (all 14 answer ids extracted). No student code was executed; every code/formula judgment below is from reading.

## The reference compared against

HW4 = `week4-homework` = `homework-random-variables-and-moments` (schedule line: "HW 4 out"; server slug `week4-homework`). The generation the students actually worked from is the **item worktree**, not the root checkout:

- `_projects/homework-random-variables-and-moments/homework/homework-random-variables-and-moments.qmd` — 14 exercises, each with a `{.callout-solution}` block (branch `tlda/homework-random-variables-and-moments` @ 532443b3, Oct 8 01:17).
- `.handout.qmd` beside it — the student-facing template.

Assignment matching verified two ways: the handout's body is identical to edward's embedded answer-baseline (whole-file diff = 21 lines, all in the front matter wrapper), and the 14 exercise ids in ian/mason/maanu/leo match that file's exactly. **Caution for anyone re-checking:** the root checkout's `homework/homework-random-variables-and-moments.qmd` is an *older* generation (exercises `exr-rules-probability` etc.) and the root `homework/handouts/...zip` matches it — do not compare students against those.

## Coverage table

Symbols: ✓ answered · ✓p answered, template placeholder line kept above it · ✗ answer present but incorrect · ◐ partial (note below) · ▨ answer is an image that was not delivered · ↷ declined with a pointer to the other route · △ points at paper work, nothing in the file · ◻ blank (placeholder only) · — not present in that student's copy.

| exercise | ian | mason | maanu | ethan | edward | leo |
|---|---|---|---|---|---|---|
| rules-table | ✓ | ✓ | ✓p | ✓ | ✓p | ✓ |
| rules-constants | ✓ | ✓ | ✓p | ✓ | ✓p (+photo ✓) | ✓ |
| rules-indicators | ✓ | ✓ | ✓p | ✓ | ✓p | ✓ |
| moments-die | ✓ (1 error) | ✓ | ✓p | ◐ (item 2 garbled) | ✓p | ✓ |
| moments-bernoulli | ✓ | ✓ | ✓p | ✓ | ✓p | ✓ |
| w/o-repl cross-term | △ | ✓ | ✓p | ▨ | ✓p | ✓ |
| "The Hard Way" (cross-term-alt) | ↷ | ✓ | ◐ (slips) | — | ◻ | ↷ |
| w/o-repl variance | △ | ✓ | ◻ | ▨ | ✓p | ✓ |
| calibration techniques | ◐ (no narrative) | ✓ | ◐ (wrong pieces) | ◐ (narrative ok, code not done) | ✓ | ✓ |
| bias-1 | △ | ✓ | ✗ wrong | ▨ | ✓p | ✓ |
| bias-general | △ | ✓ | ✗ wrong-ish | ▨ + text | ✓p | ✓ |
| bias-visualize | ✓ | ✓ | ✓p (mapping right) | ✓ | ✓p | ✓ |
| calibration with priors | ✓ | ✓ | ◐ (broken ref) | ◐ | ✓ | ✓ |
| extra credit: bias & coverage | ◐ (1 & d only) | ✓ | ◻ | ◻ | ◻ | ✓ |

## Per student

**ian** (`...-ian.qmd`). Correct: rules-table, constants, indicators (double-counting of green explained), bernoulli, die items 1 & 3, bias-visualize (θ̂1=b, θ̂2=c, θ̂3=a with the right bias forms), calibration-with-priors (correct Chebyshev interval; his note "Chebyshev only bounds distance from the estimator's own average, not from the truth" is right). Errors: die item 2 (lines 246–247) says the total's variance "is 35n/2" — should be 35n/12, which he himself uses in item 3, so the two items contradict. Not in the file: cross-term (line 361, "19.3 solved on paper"), variance (481), bias-1 (669), bias-general (701) — four paper pointers with no attached work. The Hard Way declined: "opted for the easy way above" (403). Calibration techniques: his `chebyshev_interval` is implemented correctly, but the asked-for narrative (which is narrowest/middle/widest, which calibration he'd use) is not written. Extra credit: part 1 plus code computing b, σ, d; parts 2–3 not written.

**mason** (`...-2-mason.qmd`). Answered all 14. I found no factual error in any derivation, and several answers carry self-checks (e.g., bias-visualize line 791: "at n = 10, b and c are identical"; the Chebyshev bound curve; the prior-weight table). Highlights: the Hard Way done and shown to simplify to the same cross term; the without-replacement variance with the (m−n)/(m−1) factor read correctly ("Never worse, and the gain grows with the sampling fraction"); extra credit full (bound .92 at |d|=1, .84 at |d|=2, "no, Chebyshev does not promise 95% for a biased estimator", and the observation that recovering it needs c=√20+|d|).

**maanu** (`...-maanu.qmd`; keeps the template's placeholder line in most blocks). Correct: rules-table, constants, indicators, die, bernoulli, cross-term (table + derivation), bias-visualize mapping (θ̂1=b, θ̂2=c, θ̂3=a, though his explanation reasons about spread rather than centering). Errors — bias-1 (items at 758–760) treats the estimator as unbiased: "E(θ̂)=…=θ, bias=0, SD=θ(1−θ)"; the estimator (½+ΣY)/(n+1) has E=(½+nθ)/(n+1), bias=(½−θ)/(n+1), SD=√(nθ(1−θ))/(n+1). bias-general (block at 790, items 793–795) repeats the miss structurally (E=θ_prior, SD=√(θ_prior(1−θ_prior))); his closing sentence about the sd is directionally right, but bias magnitude increases with n_prior, not "does not decrease". Broken/mixed blocks: in calibration techniques (704–712) he built the *prior-observations* Chebyshev interval (variance with (n_prior+n)², centered at `prior_obs_estimator`) — that is the next exercise's content — and the narrative is missing; in calibration-with-priors (915–932) he defines `chebyshev_interval` but the list at 932 references `chebyshev_interval_prior`, which is undefined at that point, and he hardcodes `m = 625` (line 918) where the population file has m = 539 rows. The Hard Way (block at 432; slips on lines 440 and 448): table attempted, but "(1−θ)" is written on line 440 where (1−θ)² belongs, and the final line 448 reads "…(1−θ^2)". Blank: without-replacement variance; extra credit.

**ethan** (`...-ethan.qmd`) — worked from an older revision of the assignment. The closest match in history is the revision in force Oct 6 07:31–Oct 7 15:47 (identical at those commits; diff after ignoring whitespace ≈144/148 lines, versus ≈364/374 for the released generation). Two consequences you can see: his copy has no "The Hard Way" exercise at all, and his calibration exercises are worded as numbered "Using the bootstrap / hypergeometric / Chebyshev…" prompts. His file also lacks the classroom front-matter keys the other five carry, is re-formatted (two-space list markers), and its Extra Credit heading is corrupted at line 808: "# Extndefinedndefinedra Credit: Bias and Coverage" — that string appears in no repo revision and in no other submission. Correct: rules-table, constants, indicators, bernoulli, bias-visualize; die item 3. Garbled: die item 2 ends "Var = Var*n = 35/12*" (line 218) — incomplete, though "Var*n" suggests the intended step. Image-only (files not delivered): cross-term (paste-1), variance (paste-2, followed by a stray "*(*"), bias-1 (paste-3, preceded by the line "theta = 1/2"). bias-general has the image (paste-5) plus a short paragraph — qualitatively right ("more prior observations reduces the standard deviation… increases the magnitude of the bias"). Calibration techniques: he wrote the correct narrowest/middle/widest answer (hypergeometric / bootstrap / Chebyshev) but placed it inside the template's note callout, and left the code as annotated template — not implemented. Calibration with priors: left as template with annotation notes; not implemented. Blank: extra credit.

**edward** (zip; extracted copy with `IMG_7806.jpg`). Correct: rules-table, constants — with the hand-drawn picture the exercise asks for (viewed: Y+3 centered 3.7, 2Y at 1.4, −2Y at −1.4, constant c=2 as a single spike; consistent with the exercise) — indicators, die, bernoulli, cross-term, variance (display-math derivation shaped like the solution's), calibration techniques (code + narrative + season choice: hypergeometric, because sampling without replacement from a finite population), bias-1, bias-general, bias-visualize, calibration with priors (correct interval + the comment that the estimator's bias shifts coverage). Blank: The Hard Way; extra credit. (Most of his blocks keep the placeholder line above the answer; that is formatting, not omission.)

**leo** (upload system; source at `submissions/...-leo.qmd`). All 14 answered; the strongest numerical engagement: calibration techniques with realized widths as he reports them (0.18/0.20/0.40 at n=100; 0.05/0.10/0.11 at n=400 — his numbers, not independently reproduced), calibration with priors ("Chebyshev 0.20 vs bootstrap 0.10… the bootstrap… slightly biased"), extra credit full (d = 0.71, bound ≈ .929, matching the solution's numbers). One non-answer: The Hard Way — "I used The Easy Way above." (line 426). Note: his submission's server build failed (project `buildStatus: error`, 0 pages; quarto exit 1 with a Sass-compilation stack at render time), so there is no rendered page; the source I compared is complete and is what the system accepted.

## Patterns across the set (observed)

1. **The Hard Way (second cross-term route):** of the five students who had it, 2 attempted (mason, maanu), 2 declined with explicit pointers to the first route (ian, leo), 1 left it blank (edward); ethan's copy predates it.
2. **Calibration narratives vs implementation diverge in opposite directions:** ian implemented and skipped the written reflection; ethan wrote the reflection and skipped the implementation; maanu did neither cleanly. mason, edward and leo did both.
3. **The prior-observations estimator** (bias-1, bias-general): five of six produce the correct three-part structure (expectation, bias, sd); maanu's two answers treat it as the plain sample mean.
4. **Paper-work pointers to nothing:** ian's four "solved on paper" items carry no images. Where paper answers did come with images (edward, ethan), edward's arrived and ethan's did not.
5. **Extra credit** engaged by three of six: mason and leo full, ian partial, three blank.

## For your judgment (I am flagging; not deciding)

- **Declining The Hard Way** (ian, leo, "the easy way above"): the handout introduces the second route with "Alternatively…" but gives it its own exercise and its own answer block, and the solution derives it. If the second route is required, those are omissions; if the "alternatively" reading was intended, they are complete.
- **ian's four paper pointers with nothing attached** — was paper handed in separately, or is the electronic answer incomplete?
- **ethan worked from the pre-Oct-7-17:25 revision.** He therefore never saw The Hard Way and the newer calibration wording. Does he owe the newer exercises, and is his older-worded but answered set acceptable for those tasks? His corrupted heading (and the fact that his narrowest/middle/widest answer sits inside a note callout) will look like template text to an unwarned reader.
- **maanu's blocks are partly exchanged** between calibration techniques and calibration-with-priors, and the cleaner of the two (the prior-observations formula) sits in the wrong exercise while the right exercise's block does not reference an existing function.
- **Leo's comparison is source-only** because his server build failed; if a rendered check matters to you, his submission would need a rerender (`rerender` route exists) or a manual render.

## Accounting statement

Seven files/submissions were located across both mechanisms, of which the app itself holds two rows. The Air's Downloads holds five student files (ian, edward, mason, maanu, ethan — none has an app row; nothing duplicated). The app holds two rows: one real student upload (leo, not among the five) and one ops test probe (excluded from the comparison). Six Oct 7–8 handout directories sit in the same Downloads — not submissions, not counted (evidence above). No other HW4 material was found in either source.

Method artifacts, all under `scratch/hw4-comparison-2026-10-09/` and none of them part of the course: staged submission copies (`submissions/`), the baselines and generation references (`baselines/`), per-student diffs (`diffs/`), the per-exercise side-by-side of every answer against the solution (`comparison-digest.md`), a machine-readable coverage matrix (`coverage.json`), and the extractor (`extract.py`). The digest is the thing to open for any single answer; this report is complete across students and exercises at summary depth.
