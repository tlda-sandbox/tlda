# The owner's claude.ai chats

claude.ai connects from Anthropic's servers, so its chats cannot reach a tailnet
address. This is the way in for one person, the owner. Their chats get the
hosted connector (see [One agent per chat](hosted-events.md#one-agent-per-chat)) with the permissions
of its `chatLogin` binding. A message cannot start a turn in a Claude chat; it
sees its mail the next time it calls tlda.

```
Claude's servers ──> Cloudflare ══ tunnel, opened from inside ══> tunnel ──> door ── tailnet ──> front door ──> tlda
owner's browser ── tailnet ──────────────────────────────────────────────────^
```

| Part | Where | What it can do |
| --- | --- | --- |
| Tunnel (`cloudflared`) | the door's Mac, user `_claudetunnel` | Calls Cloudflare, and hands five kinds of request to the door: `/mcp`, `/token` and the three discovery documents. |
| Door (`claude-door/door.mjs`) | the door's Mac, user `_claudedoor` | Signs Claude in with OAuth and checks the sign-in on every call. Can open a connection to the front door only. |
| Front door (`scripts/hosted-front-door.mjs`) | tlda's server, everyday user | Passes `POST /mcp/hosted` and nothing else. |

Cloudflare ends TLS, so it can read the traffic, and could misuse a sign-in while
it is in force. So could anyone who gets into the owner's Cloudflare account.

The door has two listeners, both on this computer only. The public one serves
discovery, `/token` and `/mcp`, and answers only calls that Cloudflare says came
from [Anthropic's connector addresses](https://platform.claude.com/docs/en/api/ip-addresses).
The private one, published on the tailnet, serves the page where the owner
approves a connection with a passkey, and the page that saves a passkey, which
needs a one-time code printed by `door add-passkey`. It answers only the owner's
own tailnet login, as `tailscale serve` reports it, so turning on Funnel for it
shows a stranger nothing. Every connection needs a new touch,
and is refused unless `door connect` was run in the last ten minutes.
Each run accepts one connection. A passkey shows that the owner was there, not
that they started the connection, so without this an agent could start one and
send the owner the link.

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
   `documentRead: true`, `fleetRead: true` and `fleetChat: {mode: local}`.
   `tlda config apply --only imac-role` installs it with its token. The front
   door is on when `imac.env` sets `IMAC_FRONT_DOOR_PORT`. It listens on that
   computer only, so if the door is on another one, publish it on the tailnet,
   never with Funnel:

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
   - `door.env`:

   | Line | What it is |
   | --- | --- |
   | `DOOR_NAME=example.org` | The web address Claude uses: the domain bought for this, or a name directly under it. |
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

   It creates the users, downloads Node and cloudflared checked against fixed
   sums, asks for the Cloudflare token, makes the tunnel and its DNS record,
   and starts. The token is not kept and can be deleted afterwards. The tunnel's
   settings are a file of root's on this Mac. Somebody in the Cloudflare account may
   still be able to send it others; the firewall and sandbox are what confine it. The last lines say whether the address reaches
   the door from outside, and give the code for the passkey.
3. **Test it** before Claude is connected: `door status` from outside, and
   `nc -z -G 3 <tlda's address> 443` once as yourself, which connects, and once
   with `sudo -u _claudedoor`, which must not.
4. **Owner.** In claude.ai, add a custom connector with the address
   `https://<DOOR_NAME>/mcp`. Run `door connect`, then press Connect in Claude, on
   a device that is on the tailnet. On the connector's **Permissions**, allow the
   reading tools, `login` and `ack_inbox`, and set `chat` and `reattach`
   to **Always ask**.

## When tlda's server moves

Set `FRONT_DOOR_ADDRESS` in `/Library/tlda-claude-door/etc/door.env` to the new
address, or to `127.0.0.1` with `SERVER_PORT` set to tlda's own port there if the
server moves to the door's Mac, and run `door start`. Take the published front door off the old server with
`tailscale serve --tcp=5199 off`. The sign-ins, passkeys, web address and
tunnel stay with the door, so Claude does not have to connect again as long as
the connector's token moves with the server.

## Commands

All of them need the administrator password: `sudo /Library/tlda-claude-door/door`
followed by one of these. They work over `ssh -t` as well.

| Command | What it does |
| --- | --- |
| `cut` | Closes the tunnel, stops the door and ends every sign-in. It closes even if `door.env` has a mistake in it, and says if the sign-ins have to wait. It stays closed through a restart of the computer. |
| `start` | Opens it, or restarts it to take up new settings. Claude has to connect again only after a cut. |
| `connect` | Accepts one new connection from Claude within ten minutes. Needed again only if Claude loses its sign-in, which happens after 30 days unused. |
| `add-passkey` | Prints a code that saves one passkey. |
| `lost-passkey` | Forgets every passkey, cancels a code that was not used, and ends every sign-in. Then `add-passkey` and `connect` again. |
| `address` | Makes the tunnel and its DNS record if they are missing. Asks for a Cloudflare token. |
| `remove` | Takes all of it off this computer. See [Remove](#remove). |
| `status` | What is running, whether the web address reaches the door, and how many sign-ins and passkeys there are. |

## Checks

```sh
node tests/claude-door.browser.mjs          # the door alone, in Chromium
node tests/claude-door-chain.browser.mjs    # with the real tlda server; --keep leaves it running to attack
tests/claude-door-mac.sh                    # what confines it; a disposable Mac only
```

They do not cover claude.ai itself, a working tunnel, or Tailscale's own network
interface: the Mac test uses a stand-in of the same kind.

## Remove

`door remove` stops both parts and takes their users, services, firewall rules,
programs, keys and sign-ins off this computer. It also cleans up after an install that did
not finish. These are elsewhere, and are done by hand:

- At Cloudflare: the DNS record for the web address, the tunnel
  (`tlda-claude-door-` and a date), and the API token if it still exists.
- `tailscale serve --https=8447 off` on this Mac, and
  `tailscale serve --tcp=5199 off` on tlda's server.
- The connector in Claude's settings.
- The binding and its token on tlda's server, if nothing else uses them, and the
  prepared folder.

## What can reach what

| From | To | Held by |
| --- | --- | --- |
| Internet | Cloudflare, and through it `/mcp`, `/token` and discovery on the door | Tunnel settings on this Mac, then the door's own list of paths |
| Tailnet | The sign-in page | `tailscale serve`, then the door's check of the owner's login |
| Tailnet | The front door, if it is on another computer | The connector's token |
| This Mac's users | Both of the door's ports | The sign-in, the passkey and the ten-minute window; a local program can write the headers that name the caller |
| `_claudetunnel` | Cloudflare's tunnel addresses on port 7844, its name server (`1.1.1.1`) on port 853, and the door's public port | Firewall and sandbox. The sandbox holds the ports but not Cloudflare's addresses. Some names are looked up by the system for it. |
| `_claudedoor` | The front door's one port on one address | Firewall and sandbox. The sandbox holds the port but not the address. |

Nothing listens beyond this Mac: both ports are on `127.0.0.1`. At every start
root first connects to tlda's own port (`SERVER_PORT`) and then each part's user
tries the same. A part starts only if root gets through and its user does not, so
nothing starts while tlda is down.

## What is stored where

| What | Where | Who can read it |
| --- | --- | --- |
| Cloudflare API token | Nowhere. Typed once into `door address`. | |
| Tunnel key | `etc/tunnel.json` | root, `_claudetunnel` |
| Connector's token | `etc/upstream_token`, and on tlda's server | root, `_claudedoor` |
| Passkeys (public halves), sign-ins, the one-time code | `data/door.db`; tokens and codes only as hashes | root, `_claudedoor` |
| Claude's access token (10 minutes) and refresh token (30 days, replaced at each use) | At Anthropic | |
| Settings | `etc/door.env`, `etc/tunnel.yml` | everyone on this Mac; only root can change them |

## What somebody gets by taking over

- **Cloudflare, or the owner's Cloudflare account.** They read everything Claude
  and tlda say to each other, and can put false answers in front of Claude. They also see Claude's tokens and can use them to do what a
  Claude chat can, until `door cut`. They cannot start a connection of their own,
  which needs the window and the passkey, or reach anything else here: a new
  route added at Cloudflare still ends at the tunnel's walls.
- **The Cloudflare API token.** The same, by pointing the address elsewhere, for as
  long as the token lasts. Delete it after setup.
- **The tunnel key.** A second copy of the tunnel, which Cloudflare would send some of
  Claude's calls to. The same again, for those calls.
- **The sign-in page.** Whoever runs as the everyday user can publish it to the
  internet or put another page at its address. A stranger gets a refusal. A false
  page can catch a one-time code while the owner types it, and save a passkey with
  it, but still needs a window that only the administrator password opens. `door
  status` lists the saved passkeys. A passkey cannot be used from another address.
- **Claude's side:** the owner's Claude account, or a chat that reads something
  malicious. It can message agents that run commands; Claude's own setting to ask
  before `chat` covers that, and somebody in the account can change it. It can also
  pass on what it has read through another tool in the same chat, such as web
  search or another connector, and asking before `chat` does not cover that. So use
  tlda in chats where those are off. The door cannot see or enforce that. What such a chat
  can never read is [what agents ran and students' work](hosted-events.md#one-agent-per-chat).
- **The door itself.** The connector's token, so chats of their own at the front
  door, and everything Claude sends. Not tlda's own port, other computers or files.

`oidc-provider`, Node and `cloudflared` need updates like any other dependency.
Installing one takes the administrator password.
