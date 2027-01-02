# The owner's claude.ai, gemini.google.com and Muse chats

claude.ai connects from Anthropic's servers (and optionally gemini.google.com
from Google's, and Muse from Meta's), so their chats cannot reach a tailnet address. This is the way
in for one person, the owner. Each visitor's chats get its own hosted connector
(see [One agent per chat](hosted-events.md#one-agent-per-chat)) with the
permissions of its `chatLogin` binding. A message cannot start a turn in a chat;
it sees its mail the next time it calls tlda.

```
Claude's servers ──> Cloudflare ══ tunnel, opened from inside ══> tunnel ──> door ── tailnet ──> front door ──> tlda
Gemini's servers ──> Cloudflare ══^                                            ^
Muse's servers ────> Cloudflare ══^                                            ^
owner's browser ── tailnet ────────────────────────────────────────────────────┘
```

| Part | Where | What it can do |
| --- | --- | --- |
| Tunnel (`cloudflared`) | the door's Mac, user `_claudetunnel` | Calls Cloudflare, and hands five kinds of request to the door for each configured hostname: `/mcp`, `/token` and the discovery documents, and `/authorize` for Muse's. |
| Door (`claude-door/door.mjs`) | the door's Mac, user `_claudedoor` | Signs each visitor in with its own OAuth provider and checks the sign-in on every call. Chooses the visitor by the `Host` header (any other host gets 404). Can open a connection to the front door only. |
| Front door (`scripts/hosted-front-door.mjs`) | tlda's server, everyday user | Accepts each visitor's dedicated token, passes `POST /mcp/hosted` with the matching bearer token, and passes nothing else. |

Cloudflare ends TLS, so it can read the traffic, and could misuse a sign-in while
it is in force. So could anyone who gets into the owner's Cloudflare account.

The door has two listeners, both on this computer only. The public one serves
discovery, `/token` and `/mcp`, chosen by the `Host` header:
- Claude's host answers only calls that Cloudflare says came from
  [Anthropic's connector addresses](https://platform.claude.com/docs/en/api/ip-addresses).
- Gemini's host (optional, enabled when `GEMINI_NAME`, `upstream_token_gemini`,
  and `door gemini` are set up) answers only calls from
  [Google's MCP outbound ranges](https://developers.google.com/connected-apps/mcp/server-optimization)
  plus Google's static
  [user-triggered-fetchers IPv4 ranges](https://developers.google.com/static/search/apis/ipranges/user-triggered-fetchers-google.json)
  (separate from Google Cloud customer ranges), and logs refused calls, refused
  `/token` checks, and granted `/token` exchanges without ever logging codes,
  tokens, or secrets.
- Muse's host (optional, enabled when `MUSE_NAME` and `upstream_token_muse` are
  installed) answers calls from anywhere, because Meta publishes no addresses for
  Muse. What keeps strangers out there is the sign-in: the return address is part of
  the program (`MUSE_REDIRECT`), PKCE with S256 is required, and a connection needs
  the window and the passkey. The log names each address a signed-in Muse calls from,
  so the host can be narrowed if they turn out to be few. Muse accepts sign-in
  addresses on the issuer's own domain only, so its `/authorize` sends the browser on
  to the private page, and does nothing else.
- Any other `Host` gets 404.

At most 60 refusals a minute are written to the log for each host.

Each visitor has its own `oidc-provider`, issuer, OAuth SQLite table (`oauth`
for Claude, `oauth_gemini` for Gemini, `oauth_muse` for Muse), upstream token (`etc/upstream_token` vs
`etc/upstream_token_gemini`), client, return address, cookie names, and
ten-minute connect window (`expected` vs `expected_visitor`). A token, code,
refresh token, client, return address, IP range, or window for one visitor is
always refused at the other.

The private one, published on the tailnet, serves the pages where the owner
approves a connection with a passkey (`/auth` and `/connect/…` for Claude,
`/gemini/auth` and `/gemini/connect/…` for Gemini, `/muse/auth` and `/muse/connect/…`
for Muse), the page where the owner says which app to expect (`/expect`), and the page that saves a
passkey (`/save-passkey`), which needs a one-time code printed by
`door add-passkey`. It answers only the owner's own tailnet login, as
`tailscale serve` reports it, so turning on Funnel for it shows a stranger
nothing. Every connection needs a new touch, and is refused unless
the owner said in the last ten minutes which app to expect: on `/expect`, with the
passkey, or with `door connect` (for Claude) or `door gemini` (for Gemini). Each
time accepts one connection, for that app alone, and only one that was started
afterwards: each request remembers the opening it began in. A passkey shows that the owner was
there, not that they started the connection, so without this an agent could start one
and send the owner the link. `/expect` is a blank choice that no link can fill in, and
it lists only the apps that are installed. To allow another app, or another return
address, takes the administrator password.

## Why separate macOS users

Agents run on this Mac as its everyday user. The programs, their keys and
their commands belong to root in `/Library/tlda-claude-door`, so changing them,
reading a key or running a command takes the administrator password. Each part
then runs as a hidden user of its own, with two limits that do not depend on each
other: a sandbox profile (`office/*.sb`) and firewall rules
(`office/settings.sh`). `office/part.sh` starts a part only once the rules are in
force, and stops it if they go away, within about five seconds.

tlda lets a caller on the tailnet without a key act as the owner, so the rule
that matters most is that the door can open a connection to the front door's one
port on one address. The firewall holds both. A sandbox profile cannot name
another computer, so it holds the port alone: if the firewall were gone, the door
could for those five seconds reach the same port number on other computers, but
still not tlda's own port. Give the front door a port that nothing else uses.

This does not hold against somebody who already controls the administrator's
own shell: they could change what `sudo` runs there.

## Prepare

Everything here can be done before the owner sits down, by whoever runs the
deployment. Names and addresses are examples.

1. **Connector and front door**, on tlda's server. The [`chatLogin` binding](hosted-events.md#one-agent-per-chat)
   goes in the testing role's `server.yaml` with `initializeClient: true`,
   `documentRead: true`, `fleetRead: true`, `fleetChat: {mode: local}`,
   `chatProjects`, and `chatMessages` (`all` for Claude; `own` with
   `chatExcludedAgentsFile` for Gemini, plus `chatLogin: {prefix: gemini}` and
   `tokenEnv: TLDA_GEMINI_CHAT_LOGIN_TOKEN`).
   `tlda config apply --only imac-role` installs each binding with its dedicated
   token. The front door is on when `imac.env` sets `IMAC_FRONT_DOOR_PORT`. It
   listens on that computer only, so if the door is on another one, publish it
   on the tailnet, never with Funnel:

   ```sh
   tailscale serve --bg --tcp=5199 tcp://127.0.0.1:5199
   ```
2. **Sign-in page**, on the door's Mac. Publish it on the tailnet, on a port of
   that Mac's own name that is not in use, never with Funnel:

   ```sh
   tailscale serve --bg --https=8447 http://127.0.0.1:8452
   ```
3. **Prepared folder**, on the door's Mac:

   - `upstream_token`, a copy of the role's `config/secrets/TLDA_CHAT_LOGIN_TOKEN`.
   - `upstream_token_gemini` (optional, for Gemini), a copy of the role's
     `config/secrets/TLDA_GEMINI_CHAT_LOGIN_TOKEN` (must differ from `upstream_token`).
   - `upstream_token_muse` (optional, for Muse), a copy of the role's
     `config/secrets/TLDA_MUSE_CHAT_LOGIN_TOKEN` (must differ from the others).
   - `door.env`:

   | Line | What it is |
   | --- | --- |
   | `DOOR_NAME=example.org` | The web address Claude uses: the domain bought for this, or a name directly under it. |
   | `GEMINI_NAME=gemini.example.org` | Optional. The web address Gemini uses (must differ from `DOOR_NAME`). Without it, Gemini's entrance does not exist. |
   | `MUSE_NAME=muse.example.org` | Optional. The web address Muse uses. Without it, Muse's entrance does not exist. |
   | `PRIVATE_URL=https://mac.example-tailnet.ts.net:8447` | The sign-in page as the owner's browser opens it. Passkeys belong to this host name, so changing it means saving them again. |
   | `PRIVATE_PORT=8452` | Any free port on the Mac; the one `tailscale serve` points to. |
   | `OWNER_LOGIN=owner@example.org` | The owner's tailnet login, as `tailscale whois` shows it. The page answers nobody else. |
   | `FRONT_DOOR_ADDRESS=100.100.0.2` | The tailnet address of tlda's server, in numbers (100.64 to 100.127). `127.0.0.1` if it is this Mac. |
   | `FRONT_DOOR_PORT=5199` | The front door's port there. |
   | `SERVER_PORT=443` | Optional. A port of tlda itself at that address, which has to be open: each start checks that the door cannot reach it. |

   Port 8453 must be free too, or set `PUBLIC_PORT`. The installer accepts these
   lines only, and shows the values before anything starts.

## Set up

1. **Web address.** The owner buys a domain at Cloudflare for this alone, since a
   token can edit a whole domain and not one name in it, and makes a token with
   *Account, Cloudflare Tunnel, Edit*, and in that zone only *Zone, Read* and
   *DNS, Edit*. Leave Universal SSL on; it is what gives the address its certificate.
2. **Door.** The owner runs one line, on the Mac or over `ssh -t`. It takes the
   code from a reviewed commit. The installer refuses a checkout, because whatever
   runs as the everyday user could have changed it:

   ```sh
   sudo /usr/bin/env -i HOME=/var/root PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/sh -c 'cd "$(mktemp -d /private/var/root/door.XXXXXX)" && curl -q -fsSL https://github.com/<owner>/tlda/archive/<commit>.tar.gz | tar xz --strip-components 1 && claude-door/office/install.sh <folder> && D=/Library/tlda-claude-door/door && $D address && $D start && $D add-passkey'
   ```

   To update an existing installation without touching `data/door.db`, saved
   passkeys, Claude's live sign-in, `etc/tunnel.json`, or the existing `door.env`,
   run `install.sh` (or `install.sh <folder>` if adding `GEMINI_NAME` and
   `upstream_token_gemini`, or `MUSE_NAME` and `upstream_token_muse`) and then
   `door start`. After an update from a version without `/expect`, run
   `door confirm-passkey` once: open `/expect` on the device with the passkey, and
   type what it shows.
   It creates the users, downloads Node and cloudflared checked against fixed
   sums, asks for the Cloudflare token, makes the tunnel and its DNS record,
   and starts. The token is not kept and can be deleted afterwards. The tunnel's
   settings are a file of root's on this Mac. Somebody in the Cloudflare account may
   still be able to send it others; the firewall and sandbox are what confine it. The last lines say whether the address reaches
   the door from outside, and give the code for the passkey. Type it on the
   device, save the passkey there, and then type here the eight characters that the
   device shows. They name the passkey that was just saved. Until then it does nothing.
3. **Test it** before connecting: `door status` from outside, and
   `nc -z -G 3 <tlda's address> 443` once as yourself, which connects, and once
   with `sudo -u _claudedoor`, which must not.
4. **Owner (Claude).** In claude.ai, add a custom connector with the address
   `https://<DOOR_NAME>/mcp`. Run `door connect`, then press Connect in Claude, on
   a device that is on the tailnet.
5. **Owner (Gemini, optional).**
   - Add a **proxied CNAME** DNS record at Cloudflare pointing `<GEMINI_NAME>`
     to `<tunnel id>.cfargotunnel.com` (`door status` and `door gemini` print
     the exact record).
   - In Gemini **Settings → Connected Apps**, add `https://<GEMINI_NAME>/mcp`
     and copy the return address (`https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-…`).
   - Run `sudo /Library/tlda-claude-door/door gemini`, paste that return
     address, copy the printed Client ID (`tlda-gemini`) and Client Secret into
     Gemini, press **Next**, and approve with your passkey on the tailnet.
   - If Gemini stops at the last step on Google's side, run `door gemini` again
     (press Return to keep the saved return address) and retry.
6. **Owner (Muse, optional).**
   - Add a **proxied CNAME** DNS record at Cloudflare pointing `<MUSE_NAME>` to
     `<tunnel id>.cfargotunnel.com` (`door start` and `door status` print it).
   - Open `<PRIVATE_URL>/expect`, choose Muse, and use the passkey.
   - Within ten minutes, give Muse the address `https://<MUSE_NAME>/mcp` and the
     client ID `tlda-muse`. There is no client secret. Approve with the passkey.

To connect any of them again later, start at `<PRIVATE_URL>/expect`.

## When tlda's server moves

Set `FRONT_DOOR_ADDRESS` in `/Library/tlda-claude-door/etc/door.env` to the new
address, or to `127.0.0.1` with `SERVER_PORT` set to tlda's own port there if the
server moves to the door's Mac, and run `door start`. Take the published front door off the old server with
`tailscale serve --tcp=5199 off`. The sign-ins, passkeys, web addresses and
tunnel stay with the door, so Claude, Gemini and Muse do not have to connect again as long as
the connector tokens move with the server.

## Commands

All of them need the administrator password: `sudo /Library/tlda-claude-door/door`
followed by one of these. They work over `ssh -t` as well.

| Command | What it does |
| --- | --- |
| `cut` | Closes the tunnel, stops the door and ends every sign-in of every app. It closes even if `door.env` has a mistake in it, and says if the sign-ins have to wait. It stays closed through a restart of the computer. |
| `start` | Opens it, or restarts it to take up new settings. Sign-ins survive a restart and are ended only by `cut` or `lost-passkey`. |
| `connect` | Accepts one new connection from Claude within ten minutes. Needed again only if Claude loses its sign-in, which happens after 30 days unused. |
| `gemini` | Prompts for and validates Gemini's exact Google callback URL, generates (or reuses) its client secret, restarts the door, prints its DNS record, Client ID and Client Secret, and opens Gemini's ten-minute window. Safe to run again. |
| `add-passkey` | Prints a code that saves one passkey. The device then shows eight characters to type here, and only then is the passkey in use. One that isn't confirmed within ten minutes is forgotten. |
| `confirm-passkey` | The same last step, later. Also needed once for a passkey saved before `/expect` existed: until then it approves connections, but cannot say which app to expect. |
| `lost-passkey` | Forgets every passkey, cancels a code that was not used, and ends every sign-in of every app. Then `add-passkey`, and connect each app again, starting at `/expect`. |
| `address` | Makes the tunnel and Claude's DNS record if they are missing. Asks for a Cloudflare token. |
| `remove` | Takes all of it off this computer. See [Remove](#remove). |
| `status` | What is running, whether each web address reaches the door, and how many sign-ins (for each app) and passkeys there are. |

## Checks

```sh
node tests/claude-door.browser.mjs          # the door alone (Claude, Gemini, Muse and what keeps them apart), in Chromium
node tests/claude-door-chain.browser.mjs    # with the real tlda server; --keep leaves it running to attack
tests/claude-door-mac.sh                    # what confines it, plus update from bec8e6434, door gemini and Muse; a disposable Mac only
```

They do not cover claude.ai, gemini.google.com or Muse themselves, a working tunnel,
or Tailscale's own network interface: the Mac test uses a stand-in of the same kind.

## Remove

`door remove` stops both parts and takes their users, services, firewall rules,
programs, keys and sign-ins off this computer. It also cleans up after an install that did
not finish. These are elsewhere, and are done by hand:

- At Cloudflare: the DNS record(s) for `<DOOR_NAME>` (and `<GEMINI_NAME>`, `<MUSE_NAME>`), the tunnel
  (`tlda-claude-door-` and a date), and the API token if it still exists.
- `tailscale serve --https=8447 off` on this Mac, and
  `tailscale serve --tcp=5199 off` on tlda's server.
- The connector(s) in the settings of Claude, Gemini and Muse.
- The binding(s) and token(s) on tlda's server, if nothing else uses them, and the
  prepared folder.

## What can reach what

| From | To | Held by |
| --- | --- | --- |
| Internet | Cloudflare, and through it `/mcp`, `/token` and discovery on the door for `<DOOR_NAME>` (and `<GEMINI_NAME>`, `<MUSE_NAME>` if set), and `/authorize` for `<MUSE_NAME>` alone, which only sends the browser on to the private page | Tunnel settings on this Mac (`etc/tunnel.yml`), then the door's `Host` check (unknown hosts get 404), per-visitor `cf-connecting-ip` ranges (Anthropic for Claude, Google's MCP and user-triggered-fetcher IPv4 ranges for Gemini, none for Muse), and exact path list |
| Tailnet | The sign-in pages (`/auth`, `/connect/…`, `/gemini/auth`, `/gemini/connect/…`, `/muse/auth`, `/muse/connect/…`, `/expect`, `/save-passkey`) | `tailscale serve`, then the door's check of the owner's login (Funnel refused) |
| Tailnet | The front door, if it is on another computer | Each visitor's dedicated 64-hex connector token (checked in constant time) |
| This Mac's users | Both of the door's ports | The sign-in, the passkey and the per-visitor ten-minute window; a local program can write the headers that name the caller |
| `_claudetunnel` | Cloudflare's tunnel addresses on port 7844, its name server (`1.1.1.1`) on port 853, and the door's public port | Firewall and sandbox (unchanged; no new ports). The sandbox holds the ports but not Cloudflare's addresses. Some names are looked up by the system for it. |
| `_claudedoor` | The front door's one port on one address | Firewall and sandbox (unchanged; no new ports). The sandbox holds the port but not the address. |

Nothing listens beyond this Mac: both ports are on `127.0.0.1`. At every start
root first connects to tlda's own port (`SERVER_PORT`) and then each part's user
tries the same. A part starts only if root gets through and its user does not, so
nothing starts while tlda is down.

## What is stored where

| What | Where | Who can read it |
| --- | --- | --- |
| Cloudflare API token | Nowhere. Typed once into `door address`. | |
| Tunnel key | `etc/tunnel.json` | root, `_claudetunnel` |
| Claude connector token | `etc/upstream_token`, and on tlda's server (`TLDA_CHAT_LOGIN_TOKEN`) | root, `_claudedoor` |
| Muse connector token | `etc/upstream_token_muse`, and on tlda's server (`TLDA_MUSE_CHAT_LOGIN_TOKEN`) | root, `_claudedoor` |
| Gemini connector token | `etc/upstream_token_gemini`, and on tlda's server (`TLDA_GEMINI_CHAT_LOGIN_TOKEN`) | root, `_claudedoor` |
| Gemini OAuth client secret & saved return address | `etc/gemini_client_secret`, `etc/gemini_redirect` | root, `_claudedoor` |
| Passkeys (public halves), sign-ins (`oauth` for Claude, `oauth_gemini` for Gemini, `oauth_muse` for Muse), per-visitor windows (`expected`, `expected_visitor`), the one-time code | `data/door.db`; tokens and codes only as hashes | root, `_claudedoor` |
| Claude's access token (10 minutes) and refresh token (30 days, replaced at each use) | At Anthropic | |
| Gemini's access token (10 minutes) and refresh token (30 days, reused without rotation per Google's MCP OAuth requirement) | At Google | |
| Muse's access token (10 minutes) and refresh token (30 days, replaced at each use) | At Meta | |
| Settings | `etc/door.env`, `etc/tunnel.yml` | everyone on this Mac; only root can change them |

## What somebody gets by taking over

- **Cloudflare, or the owner's Cloudflare account.** They read everything Claude,
  Gemini, Muse and tlda say to each other, and can put false answers in front of them.
  They also see OAuth tokens (and Gemini's client secret on `/token` calls) and
  can use them to do what that visitor's chat binding allows, until `door cut`.
  They cannot start a connection of their own, which needs the per-visitor
  window and the passkey, or reach anything else here: a new route added at
  Cloudflare still ends at the tunnel's walls.
- **The Cloudflare API token.** The same, by pointing the address(es) elsewhere,
  for as long as the token lasts. Delete it after setup.
- **The tunnel key.** A second copy of the tunnel, which Cloudflare would send some of
  the calls to. The same again, for those calls.
- **The sign-in page.** Whoever runs as the everyday user can publish it to the
  internet or put another page at its address. A stranger gets a refusal. A false
  page can catch a one-time code while the owner types it, and save a passkey with
  it. It does nothing until the administrator types what the device shows, and
  a page that is false all the way through could show what belongs to its own passkey.
  Codes come only from `door add-passkey`, so this is possible only while the owner
  saves a new one. Such a page could also pass on a touch meant for something else.
  A passkey cannot be used from another address.
- **Claude's, Gemini's or Muse's side:** the owner's account at Anthropic, Google or Meta, or
  a chat that reads something malicious. It can message agents that run commands
  within its binding's scope (`chatMessages: own` blocks class/excluded/newer
  agents for Gemini). It can also pass on what it has read through another tool
  in the same chat, such as web search or another connector. So use tlda in
  chats where those are off. The door cannot see or enforce that. What a chat
  can never read is [what agents ran and students' work](hosted-events.md#one-agent-per-chat),
  nor any project outside `chatProjects`. Because Gemini's refresh token does
  not rotate at each use, a stolen refresh token is not detected by replay; it
  expires after 30 days or immediately on `door cut`.
- **The door itself.** Every connector token (`upstream_token`, `upstream_token_gemini`
  and `upstream_token_muse`), so chats of their own at the front door, and
  everything Claude, Gemini and Muse send. Not tlda's own port, other computers or files.

`oidc-provider`, Node and `cloudflared` need updates like any other dependency.
Installing one takes the administrator password.
