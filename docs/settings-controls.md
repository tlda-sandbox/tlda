# Settings controls: how they go dead, and how to check

A settings control that writes a value nobody reads is worse than a missing
setting. A person changes it, nothing happens, and the only conclusion open to them
is that the app is broken. This file is the standing check against that, and the four ways it has
actually happened here.

An audit on 2026-08-12 found **8 of 45 controls in the settings panel inert**.
The inventory itself was a point-in-time disposition and is deliberately not
reproduced here; what follows is the part that stays true.

## Four routes to an inert control

Only the first is found by grepping the pref key.

**1. A revert removes the feature and leaves its control behind.** Twice,
independently:

- `865e0f717` "Revert corner rail slider controls" deleted `CornerRailSlider.tsx`,
  its CSS, and 857 lines across six files — and never touched `PrefsTab.tsx`.
- `55acda983` "Delete obsolete slide navigation mode" removed the reader; 53
  seconds later `331a4d992` "Keep slide preference surface unchanged" restored
  the control, touching only `PrefsTab.tsx` and `preferences.ts`.

The tell is a diffstat that deletes a feature's implementation files with the
settings file absent from the list. **A revert is not done until the control goes
too.**

**2. A per-shape model supersedes a global pref, and the pref survives.**
`docview-sources` lost to the docview shape's own `sources` prop; the pref stayed,
unreachable, as a second source of truth. The tell is a pref whose name matches a
shape prop.

**3. Born inert.** `bot-model` had no reader in any commit — `git log -S` returned
only `PrefsTab`. This one is convincing because `useAvailableSpawnModels` filled
it with real model names, so it looked live.

**4. Wired to a CSS variable nobody consumes.** `readabilityStyleVars` emitted
`--fleet-line-height` and no stylesheet asked for it, while `--fleet-base-font`
sat one line below with 224 consumers. **Nothing in the code looks wrong**, and no
search for the pref key can find it.

## The standing checks

### Pref keys with no reader

```sh
for k in $(grep -o "^  '[a-z-]*'" src/preferences.ts | tr -d " '"); do
  n=$(git grep -c "$k" -- src server shared bin \
        ':!src/preferences.ts' ':!src/panels/PrefsTab.tsx' 2>/dev/null | wc -l)
  [ "$n" = 0 ] && echo "NO READER: $k"
done
```

**This produces candidates, not defects.** Run as of 2026-08-12 it flagged 14 keys
and none was a defect. **A check that cries wolf gets ignored, so the triage is
part of the check.** Three reasons a flag is fine:

- **The panel is its own consumer** — `known-devices`, `device-names`,
  `prefs-open-sections` are read by `PrefsTab`, which the command excludes.
  Re-grep without the exclusion.
- **The reader is outside this repo.** Bot prefs are read in
  `~/work/tlda-bots/*/`. **Always grep the bot working copies before calling a bot
  pref dead.** `bot-self-check-enabled` (live) and `bot-model` (dead) are
  indistinguishable from inside this repo, and a reader-search that stops at the
  repo boundary reports a live control as dead.
- **Dead but not a control** — a key read into state and rendered by nothing costs
  nobody anything. It is why this list is not a bug list.

### CSS variables with no consumer

Route 4 is invisible to everything above, so check the emitter's output directly —
every property `readabilityStyleVars` returns in `src/readabilityProfile.ts`:

```sh
git grep -c "var(--fleet-line-height" -- src
```

**Re-establish "no zero left" after anyone touches that emitter.** As of
2026-08-12: base-font 224, line-height 7, touch-target 5, chrome-alpha 14,
content-alpha 7.

Chat & Activity's **Activity text size** stores a multiplier in the
`readability-profiles` preference. The default is 100% of the chat font size.
`readabilityStyleVars` emits the resolved size as `--fleet-activity-font` for
activity prose, reasoning, tool output, and edit diffs.

Appearance offers One, Fog, Warm and Power Company in Light, Dark or System.
These choices are stored on the device. System follows the OS while the app is open.
A retired family opens as One and keeps its saved scheme.

**Focus** assigns chat content and the Agents and Inbox lists to two levels in **Preferences → Appearance**.
**Foreground opacity** uses the existing `contentOpacity` setting (80% by
default). **Background opacity** uses `backgroundOpacity` (25% by default).
Both support per-device overrides.

- **Everything** (default) puts discussion, reasoning, tools, status and both lists in
  the foreground and keeps live timers running.
- **Discussion + thinking** keeps discussion and agent prose in the foreground.
  Tools, status and both lists move to the background.
- **Discussion** also moves the agent’s reasoning and progress updates to the
  background. Messages stay in the foreground.

The two narrower modes silence live tickers. Hovering never brings background
activity forward. Focus leaves chat filter choices, toolbars, menus and corner controls alone.
Within an activity card, apply each opacity once to the relevant block.
Fading the whole card would dim both levels, including nested tool output.
Apply the Inbox level only to the list and its header. Opening a conversation
restores the same reading levels as chat.

**Chrome opacity** adjusts the resting composer controls and the borders of
Chat, Agents and Search. At 0% the borders are transparent. At 150% they use
the full theme color. Their width stays fixed.

### Where the default actually lives, which is none of the places you just checked

The checks above find a control nothing reads. **They cannot find a control that is
read correctly and whose default comes from somewhere else**, and that is a
different failure with the same symptom: you change a default, ship it, and nobody
sees a change.

**`getPref` has no absent state.**

```js
export function getPref<K extends PrefKey>(key: K): (typeof DEFAULTS)[K] {
  return (key in _cache ? _cache[key] : DEFAULTS[key]) as (typeof DEFAULTS)[K]
}
```

Unset falls back to `DEFAULTS` in `src/preferences.ts`. **So that is where a
default lives.** A `*_DEFAULT` constant next to the component and a `var(--x, 60px)`
CSS fallback both look like the default and are both shadowed by it.

**And the trap on top: a presence check against `getPref` is a no-op that reads as a
fix.** On 2026-08-18 the TOC hover zone needed raising. `ZONE_WIDTH_DEFAULT` in
`TocTab.tsx` went up; `getZoneWidth()` compared the pref to that constant, so it
could not tell "unset" from "set to the default" and fell through to a legacy
`localStorage` key. That comparison was replaced with a presence check —

```js
const raw = getPref('toc-hover-zone-width')
if (raw !== undefined && …) return normalizeZoneWidth(raw)   // always taken
```

— which **always takes the first branch**, because `getPref` returns `DEFAULTS`
rather than `undefined`. `preferences.ts` held `60`. So the constant was raised,
the CSS fallback was raised, the fall-through was "fixed", and the zone stayed
60px. Three changes, each verified, each shadowed by a fourth file nobody opened.

**The check, and it is one line:**

```sh
grep -n "'<pref-key>'" src/preferences.ts
```

**If the key is in `DEFAULTS`, that number is the default and everything else is
decoration.** Change it there, and delete the shadowing constant or make it read
from the pref rather than sit beside it.

**The general form, because this is what made it survive three passes of the checks
above:** *"I verified the control is wired"* is not the same as *"I found where the
default lives"*, and from inside your own verification there is nothing that
distinguishes them — a wired control with a shadowed default passes every check on
this page. Ask the second question explicitly.

## Two traps when making an inert control real

**Wiring a control changes what people see, even when no default changes.** The
stored default was always there; it just never applied. Say which of the two you
are doing.

**Check the stored values first, and check the right store.** `readability-profiles`
is server-backed in the `fleet_prefs` table, not `localStorage` — a `localStorage`
read cannot distinguish "no stored value" from "wrong place to look", and reporting
the second as the first is an assertion about code the reader cannot check. Read it
off the server that person uses. The read is a plain GET (the tailnet is the boundary; no token):

```sh
curl -sS 'https://<your-server>/api/fleet/prefs/readability-profiles?user=<fleet-id>'
```

**Prefer a wiring that is invisible at the default.** `--fleet-line-height` was
safe to introduce because the seven prose surfaces already declared `1.5` and the
profile default *is* `1.5`, so nothing moved until the number moved. Where that is
impossible, say the exact delta: making the touch target real took a coarse-pointer
agents row from 24px to 28px.

## Device-local microphone controls

Audio device IDs, browser echo-cancellation capabilities, and OS system-audio
permissions are per-device/browser, so Voice → Microphone controls live in
`localStorage` rather than `fleet_prefs` (just like `tlda:device-pref:voice-backend`
and `tlda:device-pref:voice-input`):

- **`tlda:device-pref:mic-suppress-playback`** (**Suppress all computer audio**
  in `src/panels/VoiceMicrophonePicker.tsx`, default `false` = **Standard mic
  processing**). Read by `src/micAudioPolicy.ts` and applied to the actual
  microphone capture track in Deepgram transcription (`src/voice.mjs`),
  lecture/AV-sticky recording (`src/recording/recorder.ts`), and LiveKit room
  audio (`src/livekit/LiveRoomAudio.tsx`). Tracks requested preference separately
  from applied/verified `echoCancellation: "all"` mode and latches unsupported or
  denied system-audio states per session to avoid permission-prompt loops.
- **`tlda:call-include-collaborators`** in `sessionStorage` (**Include
  collaborators in this call** in `src/panels/VoiceMicrophonePicker.tsx`, off
  at the start of every call = Microphone only). It lasts until you leave the
  call, through reloads. While it is on, dictation also writes the others' words
  into the project's voice transcript. Shown when TLDA is connected to a LiveKit
  room, independent of playback suppression. Read by `src/livekit/liveCollaboratorAudio.ts` and mixed into
  recordings by `src/recording/recordingAudioMixer.ts` (`src/recording/recorder.ts`)
  using explicitly classified remote collaborator microphone tracks without
  muting call playback or feeding audio back into the published local mic.

## Device-local Tailscale connection setup

Tailscale automation and deep-link instructions depend on the current device's
OS and browser, so the platform override lives in `localStorage` rather than
`fleet_prefs`:

- **`tlda:device-pref:tailscale-platform-override`** (**Device** platform
  selector inside **Devices & System → Tailscale & automatic connection** in
  `src/panels/PrefsTab.tsx` and the collapsed **"Make this automatic on this
  device"** disclosure on `src/tailscale/TailscaleRecoveryUI.tsx`, default unset
  = auto-detected platform via `detectTailscalePlatform()` in
  `src/tailscale/platform.ts`). Read and updated synchronously by
  `TailscaleSetupGuide` and `TailscaleRecoveryUI` so choosing `iPhone / iPad`,
  `macOS`, `Android`, or `Other` stays in sync between the disconnected recovery
  surface and Preferences.

## Voice indicator mode

`voice-indicator-mode` (`'composer'` default / `'hud'`, Preferences → Voice →
**Voice indicator**: `In composer` / `Floating HUD`) chooses where recording
voice state shows. The default lives in `DEFAULTS` in `src/preferences.ts`
(per "Where the default actually lives" above) — `'composer'`, so recording
renders quietly in the active chat composer and falls back to `#voice-hud`
only when no visible chat composer owns the target (or during a call or radio
subtitle). When voice is off, `#voice-hud` stays hidden in both modes rather
than painting an idle `"off"` plaque; crossed-out mic icons and the absence of
voice glow carry the off state. Readers: `src/voice.mjs`
(`normalizeVoiceIndicatorMode`, the `showHud` / `showRecordingHud` routing,
meter painting, tap-resume) and `src/shapes/FleetChatShape.tsx`
(`useVoiceComposerIndicator`, mic glyph, status strip, ghost placeholder),
with live switching through the existing `subscribePref` handler in
`initVoice`. Coverage keeps the control live: unit tests drive both modes
(`tests/voice-composer-indicator.test.mjs`), and the browser suite asserts the
HUD hides in composer mode while composer chrome never renders in hud mode.

## Conversational index chat

`conversational-tlda-trial` (`false` default in `DEFAULTS` in
`src/preferences.ts`) switches the index chat between the standard **Working**
view and the quiet **Conversational** view. Production defaults remain Working
on a clean session unless explicitly enabled via Settings or `?conversational=1`.

Both modes expose the same top-of-drawer **Index chat** segmented switch
(`Working` | `Conversational`) inside the index Settings drawer (`src/App.tsx`),
backed by `applyConversationalModeSetting` (`src/fleet/conversationalMode.ts`)
and kept in live sync with **Chat & Activity → Conversational index chat** in
`src/panels/PrefsTab.tsx` (searchable via `"conversational"`, `"quiet"`, or
`"working"`). Switching in either direction clears any conflicting
`?conversational=` URL parameter, updates per-tab session state and the durable
`conversational-tlda-trial` preference, clears stale index `'working'`
presentation overrides on re-enable, and preserves the active thread and unsent
composer draft (`composerDraftStore`). Live readers: `src/App.tsx`,
`src/shapes/FleetChatShape.tsx`, and `src/panels/PrefsTab.tsx`.
