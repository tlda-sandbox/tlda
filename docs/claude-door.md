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
| Line (`office/line.sh`) | office container | Opens an SSH connection to the box and hands what arrives to the door. |
| Door (`claude-door/door.mjs`) | office container | Ends TLS, signs Claude in with OAuth, checks the sign-in on every call. Can open a connection to the front door only. |
| Front door (`scripts/hosted-front-door.mjs`) | office computer | Passes `POST /mcp/hosted` and nothing else. |

The door has two listeners. The public one serves discovery, `/token` and
`/mcp`. The private one, on the tailnet, serves the page where the owner
approves a connection with a passkey, and the page that saves a passkey, which
needs a one-time code printed at the office. Every connection needs a new touch,
and is refused unless the office ran `door.sh connect` in the last ten minutes.
Each run accepts one connection. A passkey shows that the owner was there, not
that they started the connection, so without this an agent could start one and
send the owner the link.

## Set up

1. **Connector.** In the testing role's `server.yaml`, add the `chatLogin`
   binding with `documentRead: true`, `fleetRead: true` and
   `fleetChat: {mode: local}`, and turn on the front door.
2. **Web address.** Point an A record at the box's IPv4 address. Then allow
   certificates only from the office's own account, proved through DNS. Without
   these records, whoever controls the box can get a certificate for the address
   and read the traffic. The account's address is in the certificate volume
   after the first run.

   ```
   door.example.org. CAA 0 issue "letsencrypt.org; validationmethods=dns-01; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/<number>"
   door.example.org. CAA 0 issuewild ";"
   ```

   Keep the DNS login off the box. Turn on DNSSEC.
3. **Box.** Copy `claude-door/box/fly.example.toml`, set the two values, give the
   app a dedicated IPv4 address, set `BOX_HOST_KEY` and `LINE_PUBLIC_KEY` with
   `fly secrets`, and deploy from `claude-door/box`.
4. **Office.** In `~/.config/tlda/claude-door/`:

   - `door.env`: `DOOR_NAME`, `PRIVATE_URL`, `PRIVATE_PORT`, `FRONT_DOOR_PORT`,
     `BOX_ADDRESS`, `BOX_PORT`, `ACME_EMAIL`.
   - `secrets/`: `upstream_token` (the chat login token), `line_key`,
     `box_host_key.pub`, `dns_token` (may edit this one zone).

   Publish `127.0.0.1:<PRIVATE_PORT>` as `PRIVATE_URL` with `tailscale serve`,
   never Funnel. Then `claude-door/office/door.sh start`.
5. **Owner.** Run `door.sh add-passkey` and follow what it prints. In claude.ai,
   add a custom connector with the address `https://<DOOR_NAME>/mcp`. Run
   `door.sh connect`, then press Connect in Claude, on a device that is on the tailnet.

## Commands

`door.sh cut` closes the line, stops the door and ends every sign-in. It works
from the office, whatever has happened to the box, and stays closed through a
restart of the computer until `door.sh start`. `door.sh lost-passkey` forgets
every passkey and ends every sign-in. `door.sh status` counts both.

## Checks

```sh
node tests/claude-door.browser.mjs                 # the door alone, in Chromium
node tests/claude-door-chain.browser.mjs --build   # every part, in Docker
node tests/claude-door-chain.browser.mjs --keep    # the same, left running to attack
```

These use a private certificate authority and stand-ins for the hosting edge.
They do not cover claude.ai itself, the certificate renewal, the DNS records or
the hosting company's network.

## What this does not protect against

A Claude chat that reads something malicious can use everything the binding
allows, and so can anyone who gets into the owner's Claude account.
`oidc-provider` and the base images need updates like any other dependency.
