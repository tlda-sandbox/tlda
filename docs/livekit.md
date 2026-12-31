# LiveKit voice and video

LiveKit supplies the optional real-time media path. A call is between people,
not inside a project: there is one call for the whole tlda, and it stays up
while each person moves between projects and the index. Opening tlda or a
document does not join it.

## What is wired

One call button sits at the top right of the index and of every project.

- With nobody in the call it reads **Call**. When somebody is in it, it names
  them and offers **Join**.
- In the call it names the others and has mute, camera, the transcript and
  **Leave**. It moves beside the contents panel while that is open; on a phone
  only the microphone fits there.
- Video appears in one panel over every page, with at most four tiles. It starts
  under the button, can be dragged, and stays where it is put as its owner moves
  about.
- **You ▾** on your own picture, and the ▾ beside the camera button, open the same
  menu: the cameras, with a check by the one in use, and **Hide my picture**. A
  camera chosen there takes effect in the call. If it isn't there next time, the
  browser's choice is used and the panel says so.
- Hiding your picture takes it out of your way and not off the call: a small
  camera mark says so, and pressing it brings the picture back. Alone, you always
  see yourself. Both choices are remembered on that device.
- You see yourself as in a mirror, except with a camera that faces away from you.
  What is sent isn't turned.

- Everybody's name has a crossed-out microphone while they are muted. While they
  speak, their name darkens and their picture has a thin edge.
- Dictating never changes what the call hears. While you dictate into a message
  box with the call's microphone on, the box says who **can hear this**; pressing
  that mutes the call and dictation goes on. What the call hears is also what its
  transcript gets.

Going from the index into a project keeps the same connection. During a call
**← Index** opens the index in the same page, so it does too. A move that loads
a new page, such as a reload, rejoins by itself with the microphone and camera as
they were, and so does a call the network dropped. A tab rejoins only within two
minutes of being connected, so a tab restored later never turns a microphone on
unasked. Joining from another tab of the same browser moves the call there.

Classroom students are refused the call and its transcripts. If the server has
no LiveKit credentials, the configuration probe reports `configured: false`,
there is no call button, and the token route returns HTTP 503.

## Transcripts

Every call is written down unless somebody pauses it, which anybody in the call
can do for everybody. There is one document per meeting, saying who spoke, which
project they had open and when. A meeting ends when the call has been empty for
five minutes; joining sooner continues it, also after a server restart.

Each page in the call sends its own microphone, and nobody else's, so every word
comes once and under the name of the person signed in there. It needs no
dictation, and none of it reaches a message box. The server passes the sound to
the speech service and writes the answers down itself. It keeps the sound the
service has not answered for, and sends it again if the service drops.

A call is a private conversation, and only those who were in it can list or open
its transcript. To everybody else it doesn't exist. Names in tlda are whatever
people call themselves, so this goes by browser: each is given a secret of its
own, in a cookie pages can't see, and a transcript opens for the browsers that
joined the call. **Copy link**, in the transcript menu, gives an address with a
key in it, for an agent or one's own other device.

What this doesn't stop:

- Anyone with a link can read that call, so a link sent in a chat can be used by
  every agent that reads the chat. A link can't be taken back.
- Whoever uses the browser that was in the call can read it, whatever name they use.
- Whoever can read the server's files can read them all.
- Anybody who can open this tlda can join a call, and sees who is in it.

Clearing a browser's cookies loses its transcripts. So does moving to another
browser. The files stay on the server: they are in `calls/` in the configuration
directory, outside every project, open only to the account the server runs as.
Calls from before this rule have no browser to match, and open for nobody.

`GET /api/calls` lists the calls the asking browser was in, and
`GET /api/calls/<id>/transcript.md` returns one, as Markdown or, with
`?render=1`, as a page.

Transcripts need `deepgramBridgeUrl` in `server.yaml`. Without it calls work and
the button says there is no transcript.

## Architecture

- `server/routes/livekit.mjs` exposes authenticated `/api/livekit/config` and
  `/api/livekit/token` routes. Tokens last six hours and grant publish,
  subscribe, data-publish, and own-metadata permissions in the one call room.
- `src/livekit/liveSession.ts` owns join, mute, camera, and
  runtime state, and keeps the call this tab is in across page loads. The
  button sets intent; the room controller reports runtime state.
- `src/livekit/LiveRoomAudio.tsx` is the headless LiveKit controller, mounted
  beside the page in `src/App.tsx` so it outlives the project a call began in. It
  connects to the room, publishes local media, attaches remote media, and
  cleans up on disconnect.
- `src/livekit/CallButton.tsx` is the button, and its transcript menu.
- `src/livekit/callConnection.ts` is a page's connection to `/ws/call`: who is in
  the call, and this person's own sound, which `callCapture.ts` takes from the
  microphone.
- `server/lib/call.mjs` holds who is in the call and writes the transcripts;
  `server/routes/call.mjs` serves them.
- `src/livekit/CallVideo.tsx` is the video panel, and `CameraMenu.tsx` the menu
  it shares with the button.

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
