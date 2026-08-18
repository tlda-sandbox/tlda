# Complete cross-project disposition — 2026-08-15 01:59 EDT

## Baseline

- Local `main` is clean at `3a0866fa2d5d24288953e59246beb79835afc4f7`. Nothing in this disposition was pushed or deployed.
- The deployed testing baseline for the two disposition updates below is clean `ec579bdc4`.
- Fleet has 29 open tasks: 26 pending and three dependency-blocked. One is separate active math work (`fleet:bef7-mstd2m0d`); two are post-revert chat observation; one is the old freshness-manifest dependency; the remaining 25 are stale or inactive records enumerated below. The lifecycle integration-harness task is closed after independent acceptance.
- Exact ordinary server candidate: `3a0866fa2d5d24288953e59246beb79835afc4f7`. It retains the accepted ordinary/synchronization batch, adds the wire-proved cross-environment self-MCP restart repair, and replaces unsafe managed daemon/server/bot lifecycle verbs with refusal-or-restart semantics. The real command-family harness now proves terminate → unavailable → replacement process → ready; lifecycle/config tests pass 11/11, durability passes 22/22, service/config/bot boundary scripts pass, root typecheck and the production build succeed, and `dist/index.html` names existing `assets/index-B5mEZBXO.js` and `assets/index-BwgP9lPb.css`. Advocate message `2793489` accepts the exact candidate.
- Exact separate WM server candidate: `6fb61f5b579f5f023cc40427a8526bee671fd47d`, with parents accepted WM candidate `4d395f92f` and ordinary candidate `3a0866fa2`. The independently recomputed merge tree matches exactly; the accepted WM stack is unchanged and all seven inherited ordinary lifecycle/test blobs are byte-identical to ordinary. The focused WM/read-receipt suite passes 28/28; the real command-family harness, lifecycle/config 11/11, durability 22/22, service/config/bot scripts, root forced typecheck, and production build all pass; `dist/index.html` names existing `assets/index-C5rSGtKj.js` and `assets/index-DHfpImeT.css`. Advocate message `2793569` accepts the exact candidate.

## Ordinary-app integrated batch

- Worktree: `/Users/skip/worktrees/tlda-ordinary-finish-20260814`
- Reviewed branch: `staging/ordinary-finish-20260814`, based on former `main` `c175efdb8`; fast-forwarded into local `main` at `1fa45da74`
- `0998bb9fe` — unread friendly-name rail frost; exact cherry-pick of reviewed `9518658a7`
- `1fa45da74` — composer release selects the control under the release point; exact cherry-pick of reviewed `a3ab5c91f`
- Root `npx tsc -b --force` exited 0 in the staging worktree. Independent advocate message `2784090` accepted the exact two-commit delta; local `main` was then fast-forwarded. Nothing was pushed or deployed.
- Omitted: `cec65b6fd` conflicts because `bin/cli-remaining-completion-boundary-test.mjs` was deleted on current `main`; `85cfb5b13` conflicts in `server/lib/fleet-store.mjs`; annotation-viewer commits are carried by the WM RC; the suggestion-line change already landed on `main` as `5c339f4c1`; all already-landed local-main items remain on `main` rather than being duplicated.
- `bca9b7501` completes the mint correction on the actual Agents-panel handler: `project` is carried end to end; explicit `cwd` remains authoritative; absent or unresolved working-directory authority errors before grant/spawn; legacy `doc` is rejected. Advocate message `2790887` accepts the exact stack. The testing binding registry does not currently contain `synth-combined` → `/Users/skip/work/synth-randomization`; linking it is a rollout action, not permission for a fallback.
- `b50f29dd4` is the accepted synchronization implementation head. `b999153d7` composes it with ordinary main without an extra/manual tree change. Advocate messages `2790940` and `2791146` accept the full ten-condition contract and exact composition. Focused lifecycle/materializer/resolver tests passed 53/53 locally; source correlation, complete manifest contract, source-room daemon, and source-server update-apply proofs passed.

## Chat, scrolling, and activity rendering

| Item | Current disposition |
|---|---|
| iPad/phone false bottom and elastic tail | Skip rejected the rigid-tail behavior in `b1e339d77`; `ede9aba1c` fully reverts it and is deployed. The elastic tail is restored while the earlier rendered-tail coordinate fix remains. Focused tests are 14/14, `tsc -b` passed, and live build-info/health prove exact `ede9aba1c`. Post-revert touch feel belongs to the dependent phone observation and telemetry tasks, not to the closed rigid-tail proof. |
| Ghost text too prominent | `the-list.md` records `0f5ed9efe` landed; no newer contrary code, owner report, or open task was found. Surface acceptance remains the list's `✓?`, not promoted here. |
| Unknown/Codex tool calls render as walls | Integrated locally as `ed9ed5155` + `b4ee78ad9`. Advocate message `2787157` accepts the exact source + wire-proof stack: an unknown native call/result crosses extraction, real `/ws/fleet-daemon`, `unified-server`, bounded metadata, SQLite, live and reconnect history `/ws/fleet`, untouched event conversion, and the established clipped/expandable DOM. Fresh current-main known-path and production-wire tests pass. Known typed cards remain unchanged. Not deployed. Stale task `fleet:477d-mskb2chf` predates this completed requirement. |
| Generic delayed touch response | Closed with no code change on the real deployed phone telemetry in message `2811825`; independent verdict `2816691` retires only the generic delayed-touch row. The distinct iPad-only row remains open. |
| Cannot scroll up / scrollback paging | Closed on deployed `ec579bdc4`: the real panel paged from the recent eight-row window to an earlier ten-row window while preserving the anchored reader position; independent verdict `2816692` accepts that surface proof. |
| Abstract anchored list component | The earlier rendered-tail coordinate correction remains deployed; only the later rigid-boundary behavior was reverted. The broader general window-manager RC remains separate; classroom is a later consumer, not the RC's scope. |
| Unread friendly-name rail readability | Exact reviewed change `9518658a7` is integrated on local `main` as `0998bb9fe`; it adds only a light translucent surface and 8px backdrop blur to the rail. Independent advocate message `2784090` accepted the exact diff. Not deployed. |
| Scroll-back prefetch | Still unbuilt; no current task. |
| Composer hard-lock control | Retired on current `main` as `0126a233d`. Off-bottom retains one contextual go-to-bottom control; the separate persistent hard-lock state, storage, telemetry, and control are removed. Not deployed. |
| Traffic-filter control glyphs | Current `main` `7ce690d25` replaces the DM/All text variants with one glyph language for the traffic modes; `c175efdb8` enlarges the glyph and makes the all-traffic waveform lighter and wispier. Not deployed. |

### Passive telemetry watch list

These are not tests assigned to Skip. The agent side watches the live record when a relevant session happens.

| Item | What the telemetry owner watches |
|---|---|
| Chat transition resistance/flicker | Rapid or delayed follow-off/follow-on around touch scrolling after the elastic-tail revert, correlated to the exact session and timestamps. Reachable bottom and quiet off-bottom remain the required resting behavior. |
| Scroll-back paging integrity | Paging stalls, viewport jumps, stranded reader position, and whether earlier-history advancement actually occurs while Skip scrolls back. |

## Window manager, layers, canvas, and gestures

The exact WM candidate is `6fb61f5b5`, separate from ordinary `main`. It composes prior accepted WM `4d395f92f` with accepted ordinary `3a0866fa2`. Advocate message `2793569` accepts the exact merge tree and byte-identical inherited ordinary paths. The focused WM/read-receipt suite passes 28/28; the real command-family and lifecycle gates pass; the exact production bundle and CSS named above exist. It is not pushed or deployed.

| Item | Current disposition |
|---|---|
| Make layers real; pinned-viewer drop; viewer/canvas direction | Accepted in separate candidate `daf97378e`. The package boundary, project semantics, editor-local cameras, deterministic concurrent layer convergence, managed surfaces, pointer coordinates, and drop path are all present. The candidate is built and independently gated, not deployed. |
| WM document zoom can crash the page | Accepted in `daf97378e`. Root cause: a parent-retained `GestureInterpreter` consumed timestamps from a reloadable iframe performance timeline; a clock reversal emitted runaway scale. The candidate uses the parent clock and the focused gesture-clock proof passes. Not deployed. |
| Understanding ribbon missing / steals document hits | Accepted in `daf97378e`. Stored lane, rendered lane, highlight, and hit target share the corrected geometry; the final composition gate confirms the ribbon patch is unchanged. Not deployed. |
| Touch move versus resize / self-edge resistance | Accepted in `daf97378e`. The continuous resistance and shared resize/nudge-guide contracts pass in the exact composed candidate. Not deployed. |
| Snapping guides are too loud | Still open. The guide styling must come through the theme rather than another hardcoded value; the optional setting is not part of the requirement. |
| Active snap line is not identified | Still open. The line that will actually capture must become visually distinct by tone, opacity, or colour without changing its geometric width. |
| Touch snapping | Confirmed working on the real testing-backed WM head from Skip's iPhone. Skip reports the touch snapping could be polished but he is pretty happy with it. It is no longer a WM blocker; further polish is optional. |
| Picture-in-picture ignores touch and stylus | Still open on the user-visible evidence carried by `the-list.md`. The old dependency blocker is obsolete because the fork dependency is deployed, but no integrated PIP interaction fix or newer surface proof establishes touch/pen parity. |
| Scroll direction differs by input device | The inherited record says the phone/laptop behavior was reported satisfactory, but this disposition does not carry the exact source message ID. It is therefore not promoted here to independently verified completion. The separate PIP touch/stylus and shared-physics rows remain open. |
| PIP and canvas use different gesture physics | Still open. A PIP is another camera onto the same canvas; direction, speed, zoom curve, and limits should come from one implementation rather than two handlers matched by hand. |
| Spatial view in the project tab | Deferred by Skip. It stays recorded but is not active work. |
| TOC hover-width control | Integrated locally as `e27782701`: the duplicate bottom-of-TOC thumb is removed and the existing control lives in settings, with preference semantics unchanged. Not deployed. |
| Shared Markdown chip click bursts after a delay | `5e67afccb` is on `main` and deployed. This remains `✓?` until the user-visible click behavior is established, not reopened as new work. |
| Dragging a Markdown chip creates the wrong ghost | The older chip path fix `5e67afccb` is deployed. The distinct generic Markdown-to-HUD creation failure remains open under candidate `8dc32fe75`, which lacks a clean real-gesture proof. |
| Resize snapping leaves guides behind | The inherited record says no lingering resize guides were observed, but this disposition does not carry the exact source message ID. It is therefore not promoted here to independently verified completion. The separate reported issue is that touch snapping shows no guides during the gesture. |
| Shapes drift into the document on reload | Deferred after two clean observations, one Markdown and one TeX. It returns if drift is observed again; no reproduction exists. |
| Doc viewer spins at load | Still open. The suspected fix was reverted; the established discriminator is page responsiveness, and the remount driver remains unknown. |
| Two-margin layout collapses to one margin on refresh | Deferred by Skip. A reproduction exists if the symptom returns. |
| Offline iPad reconnect leaves no record | Integrated on local `main` as `1d964399a` after independent advocate acceptance in message `2785583`. Root cause: `flush()` retired the batch before acknowledged POST; the interim path also treated `sendBeacon` queueing as success and discarded after five failures. The fix retains one stable in-flight batch until 2xx, retries after reconnect, ACKs only after append, and deduplicates repeated `deliveryId`. A fresh `tsc -b --force` exited 0 and the real loopback HTTP disconnect/reconnect/lost-ACK proof passes 1/1 on current main. Server-restart dedupe persistence is outside this row. Not deployed. |
| Place-stack forward/back over documents | The inherited record says the arrows were found at the bottom of the table of contents and accepted, but this disposition does not carry the exact source message ID. It is therefore not promoted here to independently verified completion. |
| Pen/handwriting correction lands on the wrong surface | Integrated locally through `90ffd6da6` after advocate message `2788693` accepted the exact current-main stack. Ordinary stroke completion identifies the created draw shape, converts its page bounds to screen space, and deterministically chooses the rendered word with greatest rectangle overlap; final pointer position is not used. The real consumer recognizes only that ink and sends the accepted row-scoped correction message. The integrated production-path test crosses `target` and ends outside both word and row: 1/1 passed. Not pushed or deployed. |
| Short image references | Not urgent. The established request is that chat image references use the short namespaced ref form such as `![](image#…)` instead of exposing an absolute-path URL. The inherited phrase “chips in brackets” has no recoverable specification or source message and is removed rather than presented as an unanswered question. |
| Annotation viewer narrow/touch behavior | Included in accepted WM candidate `daf97378e`. The dead/phone-only branches are removed, managed extent is generic, and the interaction contract passes on the exact composed tree. Not deployed. |
| Composer slider release selection | Exact reviewed candidate `a3ab5c91f` is integrated on local `main` as `1fa45da74`. It implements the device-independent contract: the item released on is effectively clicked, and click is the zero-distance slide. Independent advocate message `2784090` accepted the exact diff. Not deployed. The old stale `fleet:2ebc-ms8gge19` salience task is not the implementation owner. |
| Default phone layout sits in the screen-edge gesture zone | Integrated on local `main` as `6e5c356ee` after independent advocate acceptance in message `2785450`. The existing one-chat phone-default predicate selects a 64px rather than 80px top pad, translating only that fresh default upward 16px/about `1em`; dimensions, preset contents, stored anchors, multi-panel layouts, and non-phone layouts are unchanged. Not deployed. |

## Documents, editing, sync, and search

| Item | Current disposition |
|---|---|
| Markdown edits reach grammar watchers | Integrated and deployed in tlda as `c65551db2`; grammar counterpart is `fbf11e4`. A real Markdown edit reached the grammar watcher end to end, and task `fleet:f0ec-mssflaff` is closed. |
| Markdown dragged to HUD becomes embedded doc view | Independent advocate message `2784864` accepts the exact correcting stack `b1e339d77..f330d8223`; integrating `8dc32fe75` alone remains rejected. The stack is integrated on current local `main` as `6e0aadf1c` plus `bcb328a9a`: generic Markdown refs create a real bounded HUD doc view through screen-point placement, and its pinned `CanvasClipPanel` renders only the requested materialized target. The current-main delta has the same stable patch ID as the accepted stack and `git diff --check` is clean. Not deployed. |
| Doc-view interactions crash the page with React error #185 | Fixed, integrated locally as `0a22d6318`, and proved on the real resize/move path. Root cause: `FleetHudRenderGate` treated every named `VisibilityViewportProvider` as the HUD, so the selected doc-view recursively rendered fleet panels inside its nested viewport until React hit maximum update depth. The corrected gate keeps the doc-view and both HUD viewports mounted with no #185 error. Not deployed. |
| Interleaved two-writer editing | `fleet:f207-msm009ep` is 108 hours stale with no report beyond delegation. Still unproved and inactive. |
| Split `metadata.source` into `via` and `source` | `fleet:35ad-msb52r3a` is 291 hours stale with no owner report. Still open/inactive. |
| Find the conversation between two named participants | Fixed on local `main` as `c68c633a0` and independently accepted in message `2791628`. Root cause: directional matching substituted task owner `agentId` when persisted sender `from` was absent, fabricating unrelated reports into the conversation. The production WebSocket proof now returns exactly the two messages actually sent between the named participants. Not deployed. |
| Long search results say when they are incomplete and how to continue | Done and deployed as `2cb6cac1e`. A live search on the current deployment printed both that the five-result page may have more and the exact next-page or bounded-range call. |
| Codex search activity renders as the actual expandable search component | Integrated locally as `f7c2ec866` from reviewed replacement `068881874`. Compact and expanded states render the shared real search-result component; compactness is clipping, not a bespoke reconstruction. The rejected `59a512bf5` route was reverted and is not the base. Not deployed. |
| Current and historical source-span placement | Integrated locally as `420604aef` from reviewed candidate `53d370166`. Divider additions and deletions now use the same version-aware `sourceTextSpanToPdfSpans`; historical deletions supply the historical version and the proportional fallback path is removed. Not deployed. |
| A project's documents lay out horizontally and are chosen through Projects | Open. `338f81ea6` removed the incorrect inference that every linked file is a chapter, but that does not build the requested horizontal multi-document layout. |
| Clicking a shared Markdown chip must not break source sync | Implemented in ordinary candidate `c68c633a0`. Exact implementation head `b50f29dd4` satisfies all ten conditions in `scratch/sync-control-plane-replacement.md`: durable request fate, retry/restart, separate replica phases, managed manifests, unmanaged preservation, explicit build/version/mirror disposition, exact revision identity, handler readback, durable public status, and removal of in-memory/mtime authority. Advocate messages `2790940`, `2791146`, and `2791791` accept implementation and final composition. Not deployed. |
| Create an Overleaf project from a Git repository | Open; no implementation or current owner is recorded. |
| Paper dependency changes create an actionable task | The dependency graph and dry-run path are deployed. No production delivery has been observed, so an agent still needs to make a real dependency-changing edit and confirm that its task arrives; this is not something Skip is asked to notice. |
| An edit creates one obligation sized by its diff | The `edit-debt` bot exists, but nobody has checked a real edit producing the correctly sized obligation or checked that build success is no longer treated as completion. Open. |
| Manually select a project's math preamble for chat | The shoot failure was an enclosing-edit-resolution failure, not a missing manual preamble. The accepted durable resolver is integrated in ordinary `c68c633a0`: exact D/R replay survives both tested crash boundaries, immutable enclosing equation source projects into historical activity, and source retry keeps project-scoped terminal/effect authority. Manual preamble selection remains a separate open surface because the earlier configuration call still did not affect chat rendering. |
| Reference syntax controls presentation | Implemented on local `main` as `40267f183` and independently accepted in message `2791605`. Bare canonical references and bare `image#N` remain text; preserved bare local image paths remain text; existing `«…»` syntax owns chips; Markdown image syntax survives attachment materialization and owns image rendering. Not deployed. |

## Fleet, bots, identity, lifecycle, and task mechanics

| Item | Current disposition |
|---|---|
| Sesame Street identity regression | Root cause is established: reconnect-time `login()` treated a queued durable-operation placeholder as a completed response, then persisted its missing name as the literal `undefined`. Reviewed fix `ef67775a7` landed as `a1dfe4668` and is deployed; queued or malformed identity responses are rejected before memory or storage changes. Existing poisoned tabs were not mutated. |
| Mint/join lifecycle discontinuity | The prior hibernating/disappear/reappear observation remains distinct. The newly found wrong-working-directory path is fixed in ordinary `c68c633a0`: Agents-panel input carries `project`, known projects resolve their daemon binding, and absent authority errors instead of falling back to the tlda checkout. Testing currently lacks the `synth-combined` binding, so rollout must explicitly link `/Users/skip/work/synth-randomization`; no fallback is restored. |
| Notification-failure visibility; unexplained wakes; exact `nobody` search | Still open. These affect whether the fleet can be trusted and operated during core work. No matching current owner tasks. |
| Existing read-receipt wire | Repaired in ordinary `78d2b6d7` and independently accepted in message `2792234`. Root cause: mark-read persisted recipient state, but the generic broadcast sent only IDs and never delivered the authoritative updated chat row to the sender's filtered subscription. A real sender/recipient WebSocket proof now covers persisted read state, live sender `readBy`/`readers`/`recipientCount`, and fresh history readback. Not deployed. |
| Inbox affordances | Still open as separate product-surface work. No matching current owner task. |
| Task expiry notifications/timer | `fleet:6750-msmhnllc` is 100 hours stale, no report; open/inactive. |
| Drop an inbox task row onto an agent | Done. Skip confirmed the drop works in message `2776183`; the lingering task `fleet:6dcd-mso8acw0` is obsolete. |
| Lifecycle authority/Reanimate | Candidate `85cfb5b13` was reported ready on `fix/lifecycle-owner-route` with wire proof but no merge/deploy. Current main does not contain that branch by ancestry in the inspected worktree set. `fleet:a439-msjwp1z9` is stale but represents real unintegrated candidate work, not a fresh active task. |
| Earlier math-agent messages remain visible when scrolling back | The history-hole repair `4c1501876` is on `main` and deployed in `ede9aba1c`. Its server query and subscription delivery were exercised in the commit evidence; the client scrolling interaction was not checked there. Integration is established; the remaining proof is the real scroll-back surface. |
| CLI restarts its own MCP connection | Integrated locally as `f2cab5912` after one real testing restart preserved the same fleet identity, mint, tmux session, and Codex thread; advocate message `2792769` accepts it. Old task `fleet:462e-msa447dr` is obsolete but cannot be closed without a human approval event, so it remains an approval-gated record rather than active work. Not deployed. |
| Stopping the daemon must not be undone by launchd | Integrated locally as `7e05db4a1` with corrected real-command proof at `3a0866fa2`; managed stop refuses before unloading, restart is the acting KeepAlive path, and the accepted lifecycle gates pass. Old task `fleet:9ccb-msa3gfqi` is obsolete but cannot be closed without a human approval event, so it remains an approval-gated record rather than active work. Not deployed. |
| Todd confirmation task | `fleet:38c4-msrgdoqc` is obsolete: Todd is currently issuing live task check-ins to this agent, which is direct evidence the notification path is active. |
| Nobody mass-transfer tasks | Seven additional old nobody-owned tasks (`fleet:2dbc-msqxdmin`, `fleet:277f-msqraoeq`, `fleet:8160-msqor5h1`, `fleet:87a8-msqdh6mt`, `fleet:9d03-msptpck7`, `fleet:5593-msofhooo`, `fleet:afa6-msifk6gm`) all return the same nine-item transfer history. They are stale/corrupted ownership records, not seven verified live projects. |
| Agent status line reserves suggestion-chip space | Integrated on local `main` as `fb45471b3` after independent advocate acceptance in message `2784978`. The empty reserved middle grid column and span are removed, so status text uses the width not occupied by the unchanged context badge; the existing per-group suggestion rows remain untouched. Not deployed. |
| Radio live dictation visibility | `d4ece55dd` is now deployed as part of `ede9aba1c`. The actively growing draft is a four-line viewport that keeps only its own appended edge visible. Radio history ordering, retention, disappearance, and fleet-chat reader state are unchanged. |
| Radio transcript expansion | `a031252ce` is now deployed as part of `ede9aba1c`. One shared click/tap target plus Enter/Space expands the compact transcript; responsive sizing is nearly full-screen narrow and 520px/up-to-70vh wide. Compact truncation, expanded scrolling, active-dictation edge-follow, and return-to-compact are implemented without changing history ordering or disappearance. |
| Expanded radio exit and transcript scrolling | Deferred until the chat message-list abstraction is reusable. The eventual expanded reader needs an explicit X/minimize control so tapping/dragging the transcript is reserved for scrolling rather than also being the only exit gesture. |
| Radio history order at top mount | Integrated locally as `a2d284ece`: the sequence reverses only when the control is mounted at the top. Not deployed. |

## Deploy, dependencies, infrastructure, and security

| Item | Current disposition |
|---|---|
| Fork dependency / vendored tarball | Completed and deployed: `cbbd521fe` depends on the fork artifact and `480a160c5` removes the vendored tarball. `fleet:8d56-msscruqg` and the old `the-list.md` blocker are obsolete/superseded. |
| Testing daemon restart/reload | A 19:49 EDT recheck shows testing healthy at clean `ede9aba1c`, built 02:05 EDT, with build-info exact and health reporting `ok`, embedded fleet, and store up. It contains neither ordinary candidate `3a0866fa2` nor WM candidate `6fb61f5b5`; no deployment was authorized or attempted. |
| Squashed-merge visibility | Process defect remains as recorded; no current implementation task. |
| `pw` process leak | Still open as recorded; no current owner task. |
| CLI commands finish the job | Integrated locally through `e03238e50`. Advocate message `2787761` accepts the exact current-main stack: the six implementation commits are unchanged equivalents of the reviewed candidate, and the committed real-entrypoint harness covers reanimate, mint-machine readback, dismiss, permissions/move false-success failures, wake progress, restart-MCP retry, project mutations, deploy stop/start plus transient verification, uninstall failure, and `doctor --fix` partial failure. The retained harness was rerun after integration and exited 0. Task `fleet:f7a1-mstco57r` is closed. Not pushed or deployed. |
| CLI restarts its own MCP connection | Integrated locally as `f2cab5912`. One real testing command hibernated and restored the same fleet identity, mint, tmux session, and Codex thread across restart; the command intentionally terminated its caller at the restart boundary, so it was not retried. Cross-environment friendly-name resolution is unique-or-error rather than a fallback. Advocate message `2792769` accepts the integrated repair. Not deployed. |
| Managed daemon/server/bot lifecycle | Integrated locally as `7e05db4a1`, with the corrected real-command proof at `3a0866fa2`. Managed start/stop/uninstall refuse before mutation; restart is the acting KeepAlive path; config apply writes/reconciles without unloading loaded jobs; stop/readiness waits are bounded and fail with the last observed reason; implicit bootstrap/kickstart paths were removed. Lifecycle/config 11/11, durability 22/22, service/config/bot scripts, typecheck, production build, and the corrected real deploy harness pass. Advocate messages `2793156` and `2793489` accept the exact implementation and integrated proof. Not deployed. |
| Zero magic numbers; JS-to-TypeScript | Still tabled as recorded. |
| Token gating | Landed as recorded; no newer surface proof changes `✓?`. |
| Rotate the reported leaked Fly token | Done. Skip confirmed in message `2776433` that he already rotated it; the stale task is obsolete. |
| `tlda config apply` safety hold | Superseded. Skip confirmed in message `2776437` that he already ran config apply; the old “do not run” task is obsolete and must not be presented as a current hold. |

## Classroom and Bregman work

WM/classroom candidate status is owned by the separate WM disposition. The non-WM rows below remain part of the ordinary inventory.

| Item | Current disposition |
|---|---|
| Window manager RC | Exact separate server candidate is `6fb61f5b5`, composing prior accepted WM `4d395f92f` with accepted ordinary `3a0866fa2`. Advocate message `2793569` accepts the exact tree; the focused WM/read-receipt suite passes 28/28, and the real command-family and lifecycle gates, forced typecheck, production build, and named production artifacts pass. Not pushed or deployed. |
| Bregman B.2/B.3 reader-cost preservation | Completed under `fleet:dd69-mssel1av`. The closing report at 01:05:51 EDT records independent B.2/B.3 reader-cost and correctness review, concrete repair rounds, and final cumulative source-diff clearance with `git diff --check`; the advocate explicitly performed no manuscript edit or build. |
| Zach estimator specification | `fleet:bef7-msrk15dq` remains open on Skip, but the task thread is polluted with unrelated Skip delegations and does not carry a bounded specification question. It must not be presented as a clean waiting-on-Skip item from this evidence. |
| Classroom app rows (recording/playback, common book layer/demo account, stray upload text) | No current implementation task or newer disposition. All remain open as recorded. |
| Index page columns/rebuild | `fleet:80dd-ms8ligy7` and `fleet:a5d4-ms80jobb` are stale tasks for overlapping index-page work (334/343 hours). They are duplicate/superseding generations of one project, neither with a current report. |

## Documentation and release

| Item | Current disposition |
|---|---|
| README merge/photoshoot | Still tabled in the list. `fleet:efeb-mspm4yca` is a 63-hour stale task with no report and should not be treated as active. |
| Documentation taxonomy / Overleaf onboarding | Open; no owner. |
| GitHub release / late-alpha | Not done. No push/tag/deploy action was authorized or taken. |
| One-week release candidate | Not achieved: testing remains at `ede9aba1c`; accepted ordinary `3a0866fa2` and accepted WM `6fb61f5b5` are undeployed, and no frozen-version week has elapsed. |

## Complete open-task ledger

All 29 open task IDs at 19:56 EDT are accounted for below, organized by topic. Status is a mark on each row, not the organizing principle.

| Topic | Task IDs | Current status |
|---|---|---|
| External math infrastructure | `fleet:bef7-mstd2m0d` | Pending; separate active qtm/Mini reachability work. |
| Chat tail and transition observation | `fleet:20c3-mssjkl4p`, `fleet:skip-mssjjmoi` | Dependency-blocked post-revert observation records. |
| Zach estimator specification | `fleet:bef7-msrk15dq` | Pending, but its thread is polluted and contains no bounded specification question. |
| README | `fleet:efeb-mspm4yca` | Stale/inactive. |
| Task expiry and timers | `fleet:6750-msmhnllc` | Stale/inactive. |
| Editing and source metadata | `fleet:f207-msm009ep`, `fleet:35ad-msb52r3a` | Stale/inactive two-writer proof and source-field split records. |
| Activity/tool-card rendering | `fleet:477d-mskb2chf` | Stale record predating the integrated unknown-tool implementation. |
| Lifecycle and self-restart | `fleet:a439-msjwp1z9`, `fleet:462e-msa447dr`, `fleet:9ccb-msa3gfqi` | Lifecycle-authority candidate remains unintegrated; self-restart and managed-stop records are obsolete approval-gated tasks for already integrated work. |
| Historical math-message visibility | `fleet:4b96-msjw7gp3` | Stale record; repair is deployed, real scroll-back surface proof remains separate. |
| Gesture fork and transitions | `fleet:8652-msb429rs`, `fleet:278f-ms9tkedg` | Stale/inactive. |
| Wiretap deletion | `fleet:a23b-msa2bmx3` | Stale/inactive. |
| Index page | `fleet:80dd-ms8ligy7`, `fleet:a5d4-ms80jobb` | Stale overlapping generations; neither has a current report. |
| Composer slider salience | `fleet:2ebc-ms8gge19` | Stale record; not the owner of the integrated release-selection change. |
| Freshness resilience manifest | `fleet:d8fa-mrwr2xr2` | Dependency-blocked. |
| Corrupted nobody transfers | `fleet:87a8-msrlxvei`, `fleet:edff-msrlvzpj`, `fleet:2dbc-msqxdmin`, `fleet:277f-msqraoeq`, `fleet:8160-msqor5h1`, `fleet:87a8-msqdh6mt`, `fleet:9d03-msptpck7`, `fleet:5593-msofhooo`, `fleet:afa6-msifk6gm` | Nine stale ownership records carrying the same transfer history, not nine verified live projects. |

The synchronization replacement and lifecycle integration-harness tasks are closed; their accepted implementations are integrated locally.

## Historical 16:36 decision snapshot — superseded

The tables below preserve the earlier routing decision record only. They are not current status. The topic tables above and the exact 19:49 baseline are the current disposition.

### Chat, scrolling, and activity rendering

| Item | Decision | Next action |
|---|---|---|
| iPad/phone false bottom and elastic tail | Absorb into core math/Codex work surface | Keep the passive telemetry owner on the real post-revert sessions; change code only from a timestamped failure. |
| Ghost text too prominent | Absorb into core math/Codex work surface | Judge and correct it with the next activity-visibility pass rather than opening an independent styling project. |
| Unknown/Codex tool calls render as walls | Absorb into core math/Codex work surface | Extend the shared typed-card path to the unknown fallback and count unknown kinds from real records. |
| Chat transition resistance/flicker | Absorb into core math/Codex work surface | Use the existing transition telemetry task; do not revive the rejected rigid-tail route. |
| Cannot scroll up / scrollback paging | Absorb into core math/Codex work surface | Complete and prove the real-panel client paging half against the deployed server path. |
| Abstract anchored list component | Absorb into WM | Let the accepted WM foundation own the shared coordinate/anchoring abstraction after its two surface proofs. |
| Unread friendly-name rail readability | Finish now | The reviewed change is already local and isolated; include `9518658a7` in the next authorized reviewed-change deployment batch. |
| Scroll-back prefetch | Absorb into core math/Codex work surface | Implement it with the real-panel paging completion so one owner controls scroll position and fetch timing. |
| Chat transition telemetry watch | Absorb into core math/Codex work surface | Continue passive observation only when matching live records arrive. |
| Scroll-back paging telemetry watch | Absorb into core math/Codex work surface | Continue passive observation alongside the real-panel paging work. |
| Composer hard-lock control | Finish now | Already on current `main` as `0126a233d`; include it in the next authorized deployment without restoring a replacement persistent lock. |
| Traffic-filter control glyphs | Finish now | Already on current `main` as `7ce690d25` and `c175efdb8`; include both in the next authorized deployment. |

### Window manager, layers, canvas, and gestures

| Item | Decision | Next action |
|---|---|---|
| Make layers real; pinned-viewer drop; viewer/canvas direction | Absorb into WM | Complete the two-client and touch/pointer proofs on accepted head `8c5c4431f`, then integrate the RC. |
| Touch move versus resize / self-edge resistance | Absorb into WM | Use the exact real touch proof to reject or accept the current gesture behavior before integration. |
| Snapping guides are too loud | Absorb into WM | Route guide styling through the theme during the WM surface pass. |
| Active snap line is not identified | Absorb into WM | Add active-line distinction in the same guide-rendering pass without changing width. |
| Touch snapping | Finish now | Confirmed working and acceptable on the real testing-backed WM head from Skip's iPhone; remove it as an RC blocker. Further polish is optional. |
| Picture-in-picture ignores touch and stylus | Absorb into WM | Move PIP onto the accepted WM pointer/hit-policy path and prove touch/pen parity there. |
| PIP and canvas use different gesture physics | Absorb into WM | Replace the duplicate PIP handler with the shared camera physics after the RC surface proofs. |
| Spatial view in the project tab | Defer as separate product project | Retain the specification; do not mix a new Projects layout into the WM foundation. |
| TOC hover-width control | Finish now | The reviewed local commit is bounded to one existing control; ship `e27782701` in the next authorized reviewed-change batch. |
| Shared Markdown chip click bursts after a delay | Absorb into core math/Codex work surface | Establish the current user-visible click result while completing the Markdown interaction path. |
| Dragging a Markdown chip creates the wrong ghost | Absorb into core math/Codex work surface | Resolve it with the same real Markdown drag proof rather than a second drag implementation. |
| Shapes drift into the document on reload | Defer as separate product project | Keep the two clean observations; reopen only on a new timestamped reproduction. |
| Doc viewer spins at load | Absorb into core math/Codex work surface | Instrument the established responsiveness discriminator and locate the remount driver. |
| Two-margin layout collapses to one margin on refresh | Defer as separate product project | Retain the reproduction and reopen only if the symptom returns. |
| Offline iPad reconnect leaves no record | Absorb into sync | Make client-log delivery retry/acknowledge instead of deleting before POST as part of control-plane reliability. |
| Pen/handwriting correction lands on the wrong surface | Absorb into WM | Rebase the established containment work onto the accepted WM hit-policy path. |
| Short image references | Defer as separate product project | Keep the namespaced-reference requirement; it is not blocking math, sync, or WM. |
| Annotation viewer narrow/touch behavior | Finish now | The reviewed isolated commits already have narrow/wide surface proof; include them in the next authorized reviewed-change batch. |
| Composer slider release selection | Finish now | Reviewed candidate `a3ab5c91f` is staged as `1fa45da74`; include that staging commit in the authorized ordinary-app integration batch. |
| Default phone layout screen-edge clearance | Finish now | Move the default phone layout upward by about `1em` so its bottom interaction area clears the physical screen-edge gesture zone; preserve its size and internal layout. |

### Documents, editing, sync, and search

| Item | Decision | Next action |
|---|---|---|
| Markdown dragged to HUD becomes embedded doc view | Absorb into core math/Codex work surface | Review amended `f330d8223` against its successful real generic-ref drag and reload evidence; integrate only with the target-bounded clip-panel correction intact. |
| Doc-view interactions crash with React #185 | Finish now | The reviewed fix is on local `main` with real-path proof; ship `0a22d6318` in the next authorized reviewed-change batch. |
| Interleaved two-writer editing | Absorb into sync | Make the real two-writer session an acceptance proof for the replacement control plane. |
| Split `metadata.source` into `via` and `source` | Delete/close | The 294-hour task has no current consumer or report; close it unless the replacement sync contract explicitly reintroduces the distinction. |
| Find conversation between two named participants | Finish now | Completed on local `main` as `c68c633a0`; production WebSocket proof and independent gate pass. Not deployed. |
| Codex search activity shared component | Finish now | The reviewed shared-component commit is already on local `main`; ship `f7c2ec866` in the next authorized reviewed-change batch. |
| Current and historical source-span placement | Finish now | The reviewed unification is already on local `main`; ship `420604aef` in the next authorized reviewed-change batch. |
| Project documents horizontal layout through Projects | Defer as separate product project | Preserve it as a Projects/document-layout project; do not infer chapters or fold it into drag fixes. |
| Shared Markdown chip must not break source sync | Absorb into sync | Cover chip-added files, add/delete/rename, and rejection recovery in the replacement control-plane acceptance matrix. |
| Create Overleaf project from Git repository | Defer as separate product project | Keep it as a discrete import/integration feature. |
| Paper dependency change creates actionable task | Finish now | This is a bounded wire proof: make one disposable dependency-changing edit and confirm the resulting task crosses the production boundary. |
| Edit creates one obligation sized by its diff | Finish now | This is a bounded bot proof: use one disposable real edit and compare the produced obligation to that diff. |
| Manual preamble selection and enclosing edit resolver | Absorb into core math/Codex work surface | Keep `ca79c82e9`, `18359c77c`, and `1cb293a26` rejected. Build on sync `c407b5624`; preserve the accepted D/R replay, full retry_pending envelope, project-scoped finish, enclosing math scope, and Codex/Claude/Goose normalization with the required real crash-boundary proofs. |
| Dead manual full-overlay producer/consumer | Delete/close | Remove both dead ends and their controls/tests; the accepted shared source-span path supersedes them. |
| Reference syntax controls presentation | Finish now | Completed on local `main` as `40267f183`; focused producer/render proof and independent gate pass. Not deployed. |

### Fleet, bots, identity, lifecycle, and task mechanics

| Item | Decision | Next action |
|---|---|---|
| Mint/join lifecycle discontinuity | Finish now | Trace the underlying state transitions represented by the hibernating flash and disappear/reappear before changing UI behavior. The deployed `delegate(mint:)` readiness gate is separate and does not close this row. |
| Notification-failure visibility; unexplained wakes; exact nobody search | Absorb into core math/Codex work surface | Establish trustworthy delivery-failure reporting, diagnose unexplained lifecycle activity, and make exact nobody search reliable as part of operating the fleet. |
| Existing read-receipt wire | Finish now | Completed in ordinary `78d2b6d7`; the production sender/recipient WebSocket proof and independent gate pass. Not deployed. |
| Inbox affordances | Defer as separate product project | Keep general inbox product-surface work separate from operational correctness. |
| Task expiry notifications/timer | Delete/close | Close the 104-hour ownerless task; refile from a current failure if the feature is still wanted. |
| Lifecycle authority/Reanimate | Finish now | The wire-proved candidate is bounded and already reviewed; rebase/check it against current main, then include it in an authorized integration batch. |
| Earlier math-agent messages visible on scrollback | Absorb into core math/Codex work surface | Complete the real scroll-back surface proof with the paging work. |
| CLI restarts its own MCP connection | Finish now | Run the real CLI restart command once; close on observed reconnection. |
| Daemon stop versus launchd | Finish now | Run one direct stop/status check; either close the stale task or repair the exact relaunch path found. |
| Nobody mass-transfer tasks | Delete/close | Archive the nine duplicate/corrupted ownership records; they are not nine live projects. |
| Agent status line reserves suggestion-chip space | Finish now | Stop reserving suggestion-chip space inside the ordinary agent status line so the status text gets the full line; suggestion-chip sets then render as their own lines. |
| Expanded radio exit and transcript scrolling | Defer as separate product project | Wait for the reusable chat message-list abstraction, then add X/minimize and independent scrolling. |
| Radio history order at top mount | Finish now | The reviewed local commit is isolated; ship `a2d284ece` in the next authorized reviewed-change batch. |

### Deploy, infrastructure, classroom, and release

| Item | Decision | Next action |
|---|---|---|
| Testing daemon deployment gap | Finish now | When deployment is authorized, ship the reviewed local-main batch together and verify the new build-info stamp and health. |
| Squashed-merge visibility | Defer as separate product project | Treat it as repository/process tooling rather than product work. |
| `pw` process leak | Finish now | The scope is bounded to leaked pooled-browser processes: identify the owner lifecycle and close the leak without a browser rig. |
| CLI commands finish the job | Finish now | Integrated locally through `e03238e50`; include the accepted stack in the next authorized deployment. |
| Zero magic numbers; JS-to-TypeScript | Defer as separate product project | Keep tabled; do not turn current fixes into a broad rewrite. |
| Token gating | Finish now | The implementation is deployed; perform the one bounded current-surface authorization check that the existing `✓?` lacks, then close it. |
| Window manager RC / classroom foundation | Absorb into WM | Architecture is accepted; complete only the two remaining surface proofs, then integrate the foundation. |
| Bregman B.2/B.3 reader-cost preservation | Absorb into core math/Codex work surface | Keep the advocate review inside the active math track. |
| Zach estimator specification | Absorb into core math/Codex work surface | Recover the bounded mathematical question from its project record before further work; do not present the polluted task as waiting on Skip. |
| Classroom recording/playback, common layer/account, stray upload text | Defer as separate product project | Start after the WM foundation integrates; keep classroom product choices out of the RC. |
| Index page columns/rebuild | Delete/close | Close the two stale overlapping tasks; refile one current index project if the request returns. |
| README merge/photoshoot | Defer as separate product project | Keep tabled until the product surface being documented is stable. |
| Documentation taxonomy / Overleaf onboarding | Defer as separate product project | Retain as documentation work separate from current implementation tracks. |
| GitHub release / late-alpha | Defer as separate product project | Release only after an authorized deployment and the release-candidate gate. |
| One-week release candidate | Defer as separate product project | Start the clock only from an integrated, deployed, frozen candidate. |

## Reconciliation limits

This is a current repository/fleet disposition plus a fresh 19:49 EDT measurement of the running testing deployment, not a claim that every old `✓?` user-visible row has now been accepted. Where no newer evidence existed, the row's existing exit condition remains the disposition. Task-thread reads for Skip-owned and nobody-owned tasks return mixed unrelated histories; those are marked unreliable rather than laundered into owner reports. The ordinary and WM candidates are verified local artifacts only: neither was pushed or deployed.
