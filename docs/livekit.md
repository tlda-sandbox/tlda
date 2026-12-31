# LiveKit voice and video

LiveKit supplies the optional real-time media path. A call is between people,
not inside a project: there is one call for the whole tlda, and it stays up
while each person moves between projects and the index. Opening tlda or a
document does not join it.

## What is wired

Open the table-of-contents panel and use its microphone and camera glyphs:

- The microphone joins the call. Once joined, the same glyph mutes or unmutes
  the local microphone.
- The camera joins if necessary and then turns the local camera on or off.
  Dragging the camera glyph places the video panel.
- Remote audio is subscribed automatically.
- Local and remote camera tracks appear in a `fleet-video` canvas shape in the
  open project, with at most four visible tiles. The automatically created shape
  is removed when the call ends or the project closes.
- Call microphone and participant state is published to the existing speech
  HUD rather than a separate call toolbar.

Opening a project from the index keeps the same connection. Moves that load a
new page, such as going back to the index or reloading, rejoin by themselves
with the microphone and camera as they were. So does a call the network
dropped. A tab rejoins only within two minutes of being connected, so a tab
restored later never turns a microphone on unasked. Joining from another tab of
the same browser moves the call there.

There is currently no explicit leave button in this UI. Recording and instant
replay are not implemented here.

Classroom students are refused a token. If the server has no LiveKit
credentials, the configuration probe reports `configured: false`, the
table-of-contents panel omits the microphone and camera controls completely, and
the token route returns HTTP 503.

## Architecture

- `server/routes/livekit.mjs` exposes authenticated `/api/livekit/config` and
  `/api/livekit/token` routes. Tokens last six hours and grant publish,
  subscribe, data-publish, and own-metadata permissions in the one call room.
- `src/livekit/liveSession.ts` owns join, mute, camera, spatial-audio, and
  runtime state, and keeps the call this tab is in across page loads. The TOC
  sets intent; the room controller reports runtime state.
- `src/livekit/LiveRoomAudio.tsx` is the headless LiveKit controller, mounted
  beside the page in `src/App.tsx` so it outlives the project a call began in. It
  connects to the room, publishes local media, attaches remote media, manages
  spatial audio, updates the speech HUD, and cleans up on disconnect.
- `src/panels/TocTab.tsx` renders the microphone and camera controls.
- `src/livekit/LiveVideoPanel.tsx` places the video panel on the open project's
  canvas, and `src/shapes/FleetVideoShape.tsx` renders it.

## Configuration

The tlda server needs these server-side values:

```sh
LIVEKIT_URL=wss://your-livekit-host
LIVEKIT_API_KEY=...
LIVEKIT_API_SECRET=...
```

`LIVEKIT_WS_URL` may be used as an alternate URL input. The browser receives
only the configured status and scoped token responses from tlda.

On the iMac role, set the three values in the role's `config/imac.env`, which
`scripts/imac-role/role-start.sh` sources at boot, and restart the role. For the
remaining Fly applications (`pic`, `pic-dev`), put the three values in
`~/.livekit`, then run:

```sh
scripts/set-livekit-secrets.sh <fly-app>
```

Setting Fly secrets restarts the selected application. The token endpoint
returns room, URL, and token fields when configuration is valid.
