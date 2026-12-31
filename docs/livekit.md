# LiveKit voice and video

LiveKit supplies the optional real-time media path. A call is between people,
not inside a project: there is one call for the whole tlda, and it stays up
while each person moves between projects and the index. Opening tlda or a
document does not join it.

## What is wired

**Voice** and **Video** at the foot of the contents, in a project, join and leave.
Turning either on joins the call. Video turns Voice on too when it joins. With both
off you have left: you hear nothing, nobody sees you there, and the browser lets
go of the microphone and camera.

**Video**, in the Shapes menu, is a panel like any other. It moves, resizes,
enlarges and closes with the same controls as a chat, and those have a dark
behind them because there is a picture under them.

- It shows everybody in the call, up to four, with their name, and their picture
  if their camera is on. A crossed-out microphone marks whoever is muted, and a
  thin edge whoever is speaking.
- When a camera comes on and your project has no Video panel, one opens by itself.
  In the next project one opens at the same place and size. If you close it, it
  stays closed for that call until you turn your camera on or take another from
  the menu. The one that opened by itself goes when you leave.
- The microphone on your own tile mutes. Muting is not leaving, so the contents
  still say Voice is on.
- **You ▾** beside it has the cameras, with a check by the one in use, and **Hide my
  picture**. A camera chosen there takes effect in the call. If it isn't there
  next time, the browser's choice is used and the panel says so.
- Hiding your picture takes it out of your way and not off the call: a small
  camera mark says so, and pressing it brings the picture back. Alone, you always
  see yourself. Both choices are remembered on that device.
- You see yourself as in a mirror, except with a camera that faces away from you.
  What is sent isn't turned.

The index has no canvas, so it shows no video and has no Voice or Video. A call
goes on there with its sound. A phone has no Shapes menu and doesn't close panels.

Going from the index into a project keeps the same connection. During a call
**← Index** opens the index in the same page, so it does too. A move that loads
a new page, such as a reload, rejoins by itself with the microphone and camera as
they were, and so does a call the network dropped. A tab rejoins only within two
minutes of being connected, so a tab restored later never turns a microphone on
unasked. Joining from another tab of the same browser moves the call there.

Classroom students are refused the call and its transcripts. If the server has
no LiveKit credentials, the configuration probe reports `configured: false`,
there is no Voice or Video in the contents, and the token route returns HTTP 503.

## Transcripts

Every call is written down. Nothing on screen says so yet, or offers the
transcripts. There is one document per meeting, saying who spoke, which
project they had open and when. A meeting ends when the call has been empty for
five minutes; joining sooner continues it, also after a server restart.

Each page in the call sends its own microphone, and nobody else's, so every word
comes once and under the name of the person signed in there. It needs no
dictation, and none of it reaches a message box. The server passes the sound to
the speech service and writes the answers down itself. It keeps the sound the
service has not answered for, and sends it again if the service drops.

Everybody who can open this tlda can read the transcripts. They are kept in `calls/` in the configuration directory, outside every
project. `GET /api/calls` lists them and `GET /api/calls/<id>/transcript.md`
returns one, as Markdown or, with `?render=1`, as a page.

Transcripts need `deepgramBridgeUrl` in `server.yaml`. Without it calls work and
are not written down.

## Architecture

- `server/routes/livekit.mjs` exposes authenticated `/api/livekit/config` and
  `/api/livekit/token` routes. Tokens last six hours and grant publish,
  subscribe, data-publish, and own-metadata permissions in the one call room.
- `src/livekit/liveSession.ts` owns join, mute, camera, and
  runtime state, and keeps the call this tab is in across page loads. The
  contents and the Video panel set intent; the room controller reports runtime state.
- `src/livekit/LiveRoomAudio.tsx` is the headless LiveKit controller, mounted
  beside the page in `src/App.tsx` so it outlives the project a call began in. It
  connects to the room, publishes local media, attaches remote media, and
  cleans up on disconnect.
- `src/livekit/callConnection.ts` is a page's connection to `/ws/call` during a
  call. It sends this person's own sound, which `callCapture.ts` takes from the
  microphone.
- `server/lib/call.mjs` holds who is in the call and writes the transcripts;
  `server/routes/call.mjs` serves them.
- `src/shapes/FleetVideoShape.tsx` is the Video panel and
  `src/livekit/CallPictures.tsx` what it shows. `CallVideoPanel.tsx` opens one
  during a call, and `callVideoPlace.ts` remembers where it was.

## Echo

The others' voices play from ordinary audio elements, and must go on doing so.
A browser cancels echo by taking what it plays out of what the microphone hears.
Chrome's `remote-only` mode counts only a call's own sound, and sound sent through
Web Audio, for instance to give each voice a direction, no longer counts. With a
speaker feeding a microphone, that sent the other person's voice back to them as
loudly as with no cancelling at all. Played from the element it was silent in
every mode.

The client log has what the call's microphone got, when it starts and when it
changes: `the call’s microphone started`, with `echoCancellation`.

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
