# The owner's claude.ai chats

claude.ai connects from Anthropic's servers, so its chats cannot reach a tailnet
address. This is the way in for one person, the owner. Their chats get the
hosted connector (see [One agent per chat](hosted-events.md#one-agent-per-chat)) with the permissions
of its `chatLogin` binding. A message cannot start a turn in a Claude chat; it
sees its mail the next time it calls tlda.

```
Claude's servers ── TLS ──> box ── same TLS, through a line the office opened ──> door ──> front door ──> tlda
owner's browser ── tailnet ──────────────────────────────────────────────────────^
```

| Part | Where | What it can do |
| --- | --- | --- |
| Box (`claude-door/box`) | rented machine | Passes sealed connections from [Anthropic's connector addresses](https://platform.claude.com/docs/en/api/ip-addresses). Holds no certificate, page, passkey or token. |
| Line (`office/line.sh`) | office Mac, user `_claudeline` | Opens an SSH connection to the box and hands what arrives to the door. |
| Door (`claude-door/door.mjs`) | office Mac, user `_claudedoor` | Ends TLS, signs Claude in with OAuth, checks the sign-in on every call. Can open a connection to the front door only. |
| Certificate (`office/certificate.sh`) | office Mac, user `_claudecert` | Renews the certificate. Can call public servers only, never this computer, the local network or the tailnet. |
| Front door (`scripts/hosted-front-door.mjs`) | office Mac, everyday user | Passes `POST /mcp/hosted` and nothing else. |

The door has two listeners. The public one serves discovery, `/token` and
`/mcp`. The private one, on the tailnet, serves the page where the owner
approves a connection with a passkey, and the page that saves a passkey, which
needs a one-time code printed at the office. Every connection needs a new touch,
and is refused unless the office ran `door connect` in the last ten minutes.
Each run accepts one connection. A passkey shows that the owner was there, not
that they started the connection, so without this an agent could start one and
send the owner the link.

## Why separate macOS users

Agents run on the office Mac as its everyday user. The programs, their keys and
their commands belong to root in `/Library/tlda-claude-door`, so changing them,
reading a key or running a command takes the administrator password. Each part
then runs as a hidden user of its own, with two limits that say the same thing
and do not depend on each other: a sandbox profile (`office/*.sb`) and firewall
rules (`office/settings.sh`). `office/part.sh` starts a part only once the rules
are in force, and stops it if they go away, within about five seconds.

A sandbox profile cannot name address ranges, so what keeps the certificate
program from the local network and the tailnet is the firewall alone. It is
therefore started only for the minute or so a renewal takes, twice a day, and
the rules are checked twice a second while it runs.

tlda itself listens on the same Mac and lets a caller without a key act as the
owner, so the rule that matters most is that the door can open a connection to
the front door's port and to no other.

This does not hold against somebody who already controls the administrator's
own shell: they could change what `sudo` runs there.

## Prepare

Everything here can be done before the owner sits down, by whoever runs the
deployment. Names and addresses are examples.

1. **Connector and front door.** The [`chatLogin` binding](hosted-events.md#one-agent-per-chat)
   goes in the testing role's `server.yaml` with `initializeClient: true`,
   `documentRead: true`, `fleetRead: true` and `fleetChat: {mode: local}`.
   `tlda config apply --only imac-role` installs it with its token. The front
   door is on when `imac.env` sets `IMAC_FRONT_DOOR_PORT`. If
   `scripts/imac-role/role-status.sh` already reports it listening and the token
   file exists, only those four settings remain to be compared.
2. **Box.** On a computer signed in to Fly:

   ```sh
   cp claude-door/box/fly.example.toml box.toml    # set app, DOOR_NAME, OFFICE_ADDRESS
   fly apps create example-claude-box
   fly ips allocate-v4 --app example-claude-box    # dedicated; this is BOX_ADDRESS
   ssh-keygen -q -t ed25519 -N '' -C '' -f box_host_key
   ssh-keygen -q -t ed25519 -N '' -C '' -f placeholder
   fly secrets set --stage --app example-claude-box \
     BOX_HOST_KEY="$(cat box_host_key)" LINE_PUBLIC_KEY="$(cat placeholder.pub)"
   (cd claude-door/box && fly deploy --ha=false -c ../../box.toml)
   ```

   `OFFICE_ADDRESS` is the public IPv4 address the office Mac calls from
   (`curl -4 https://ifconfig.me` there). If it changes, the box refuses the
   line, Claude cannot reach tlda and nothing else happens; set the new one and
   deploy again. The private half of the host key goes to `BOX_HOST_KEY` and is
   then deleted; `box_host_key.pub` goes in the prepared folder. The placeholder
   keeps the box running until the real key exists.

   From the office Mac, `nc -vz <BOX_ADDRESS> 2222` should connect. If it does
   not, its network blocks that port, and that has to be solved first.
3. **Sign-in page.** Publish it on the tailnet, on a port of the office Mac's own
   name that is not in use, never with Funnel:

   ```sh
   tailscale serve --bg --https=8446 http://127.0.0.1:8452
   ```
4. **Prepared folder**, on the office Mac:

   - `box_host_key.pub`, from step 2.
   - `upstream_token`, a copy of the role's `config/secrets/TLDA_CHAT_LOGIN_TOKEN`.
   - `door.env`:

   | Line | What it is |
   | --- | --- |
   | `DOOR_NAME=door.example.org` | The web address Claude uses: a name in the domain bought for this. |
   | `PRIVATE_URL=https://mac.example-tailnet.ts.net:8446` | The sign-in page as the owner's browser opens it. Passkeys belong to this host name, so changing it means saving them again. |
   | `PRIVATE_PORT=8452` | Any free port on the Mac; the one `tailscale serve` points to. |
   | `FRONT_DOOR_PORT=5199` | The value of `IMAC_FRONT_DOOR_PORT`. |
   | `BOX_ADDRESS=203.0.113.20` | From step 2. |
   | `ACME_EMAIL=owner@example.org` | Where Let's Encrypt writes if a certificate is in trouble. It goes to Let's Encrypt only. |

   Port 8453 must be free too, or set `PUBLIC_PORT`.

## Set up

1. **Web address.** The owner buys a domain at Cloudflare for this alone: a token
   can edit a whole domain, not one name in it. Turn on DNSSEC. Turn **off**
   Universal SSL: while it is on, Cloudflare answers with CAA records of its own
   that let any Let's Encrypt account in, and its dashboard does not show them.
   Make a token with Zone Read and DNS Edit in that zone only.
2. **Office.** The owner runs one line, on the Mac or over `ssh -t`. It takes the
   code from a reviewed commit. The installer refuses a checkout, because whatever
   runs as the everyday user could have changed it:

   ```sh
   sudo sh -c 'cd "$(mktemp -d /private/var/root/door.XXXXXX)" && curl -fsSL https://github.com/<owner>/tlda/archive/<commit>.tar.gz | tar xz --strip-components 1 && claude-door/office/install.sh <folder> && D=/Library/tlda-claude-door/door && $D start && $D address'
   ```

   It creates the users, downloads Node and lego checked against fixed sums,
   makes the key for the line, asks for the Cloudflare token, gets the
   certificate, and puts the DNS records in place. Those are the address and two
   CAA records that allow certificates only from the office's own account,
   proved through DNS. Without them, whoever controls the box can get a
   certificate for the address and read the traffic. It ends with
   `lock: right`. Do not connect Claude until it says that.
3. **Line.** Its public key is in `/Library/tlda-claude-door/etc/line_key.pub`,
   which anyone on the Mac can read. Whoever prepared the box runs
   `fly secrets set --app example-claude-box LINE_PUBLIC_KEY="..."`, which
   restarts it. The line tries every five seconds, so nothing waits for this.
4. **Test it** before Claude is connected: from outside, and by stopping
   its services, removing its own firewall rules
   (`pfctl -a com.apple/tlda-claude-door -F rules`) and starting it again. A restart of the Mac tests the
   same thing, but with FileVault on somebody then has to unlock it in person.
5. **Owner.** Run `door add-passkey` and follow what it prints. In claude.ai, add
   a custom connector with the address `https://<DOOR_NAME>/mcp`. Run `door
   connect`, then press Connect in Claude, on a device that is on the tailnet.

## Commands

All of them need the administrator password: `sudo /Library/tlda-claude-door/door`
followed by one of these. They work over `ssh -t` as well.

| Command | What it does |
| --- | --- |
| `cut` | Closes the line, stops the door and ends every sign-in, whatever has happened to the box. It stays closed through a restart of the computer. |
| `start` | Opens it. Claude has to connect again after a cut. |
| `connect` | Accepts one new connection from Claude within ten minutes. Needed again only if Claude loses its sign-in, which happens after 30 days unused. |
| `add-passkey` | Prints a code that saves one passkey. |
| `lost-passkey` | Forgets every passkey and ends every sign-in. Then `add-passkey` and `connect` again. |
| `address` | Puts the DNS records in place and checks them from outside. |
| `status` | What is running, and how many sign-ins and passkeys there are. |

## Checks

```sh
node tests/claude-door.browser.mjs                 # the door alone, in Chromium
node tests/claude-door-chain.browser.mjs --build   # the whole way in; needs Docker
node tests/claude-door-chain.browser.mjs --keep    # the same, left running to attack
tests/claude-door-mac.sh                           # what confines the office end; a disposable Mac only
```

These use a private certificate authority and stand-ins for the hosting edge.
They do not cover claude.ai itself, the certificate renewal, the DNS records or
the hosting company's network.

## What this does not protect against

A Claude chat that reads something malicious can use everything the binding
allows, and so can anyone who gets into the owner's Claude account.
`oidc-provider`, Node, lego and the box's image need updates like any other
dependency. Installing one takes the administrator password.
