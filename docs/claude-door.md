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

## Set up

1. **Connector.** In the testing role's `server.yaml`, add the `chatLogin`
   binding with `documentRead: true`, `fleetRead: true` and
   `fleetChat: {mode: local}`, and turn on the front door.
2. **Web address.** Buy a domain for this alone: a Cloudflare token can edit a
   whole domain, not one name in it. Point an A record at the box's IPv4
   address. Turn on DNSSEC. Then allow certificates only from the office's own
   account, proved through DNS. Without these records, whoever controls the box
   can get a certificate for the address and read the traffic.

   ```
   door.example.org. CAA 0 issue "letsencrypt.org; validationmethods=dns-01; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/<number>"
   door.example.org. CAA 0 issuewild ";"
   ```

   The account number is in `certificates/accounts` after the first certificate.
   Keep the DNS login off the box.
3. **Box.** Copy `claude-door/box/fly.example.toml`, set the two values, give the
   app a dedicated IPv4 address, set `BOX_HOST_KEY` and `LINE_PUBLIC_KEY` with
   `fly secrets`, and deploy from `claude-door/box`.
4. **Office.** Run `sudo claude-door/office/install.sh`. It creates the users and
   downloads Node and lego, checked against fixed sums. Put these in
   `/Library/tlda-claude-door/etc` and run it again:

   - `door.env`: `DOOR_NAME`, `PRIVATE_URL`, `PRIVATE_PORT`, `FRONT_DOOR_PORT`,
     `BOX_ADDRESS`, `ACME_EMAIL`, one `NAME=value` on each line.
   - `upstream_token` (the chat login token), `line_key`, `box_host_key.pub`,
     and `dns_token`.

   Publish `127.0.0.1:<PRIVATE_PORT>` as `PRIVATE_URL` with `tailscale serve`,
   never Funnel. Then `sudo /Library/tlda-claude-door/door start`.
5. **Owner.** Run `sudo /Library/tlda-claude-door/door add-passkey` and follow
   what it prints. In claude.ai, add a custom connector with the address
   `https://<DOOR_NAME>/mcp`. Run `door connect`, then press Connect in Claude,
   on a device that is on the tailnet.

## Commands

All of them need the administrator password: `sudo /Library/tlda-claude-door/door`
followed by one of these.

| Command | What it does |
| --- | --- |
| `cut` | Closes the line, stops the door and ends every sign-in, whatever has happened to the box. It stays closed through a restart of the computer. |
| `start` | Opens it. Claude has to connect again after a cut. |
| `connect` | Accepts one new connection from Claude within ten minutes. Needed again only if Claude loses its sign-in, which happens after 30 days unused. |
| `add-passkey` | Prints a code that saves one passkey. |
| `lost-passkey` | Forgets every passkey and ends every sign-in. |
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
