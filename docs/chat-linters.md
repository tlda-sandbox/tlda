# Chat warnings

Chat delivers the message and returns content warnings to the sender. The
warnings stay out of the recipient's message. A warning on a stored message
includes its ID so the sender can repair broken links or syntax with
`amend_id`. A queued message has no server ID yet. Storage, notification and
reading remain separate events.

## What the sender checks

The MCP handler in `mcp-server/fleet-tools.mjs` checks Markdown and math,
extracts choice chips from `.suggest` sections and prepares attachments.
Unusable suggestion syntax leaves the original text in the message.
Choice chips require one human recipient.

`shared/message-processing.mjs` checks local file references on the sender's
machine. Existing files follow the usual attachment rules. A missing path
stays as written, including in Markdown links and inline code. Fenced code
and remote URLs are excluded from the local check. A file used as the
message body still needs a readable selection so there is text to send.

## What the server checks

Chat goes directly from MCP to the fleet server. On sends and amendments,
`server/unified-server.mjs` returns any agent warnings in the response.
A Markdown link or anchor to `/docs/<project>/...` can reach a built page,
a lazy Markdown column, a historical page or a source location. The server
checks those destinations using the document route's lookups. It skips code
spans, fences, absolute URLs and unrelated routes.

Only explicit `outline: true` enables outline checks. The server reads
`chatLinters` from `server.yaml`. Each outline check is off unless enabled.

```yaml
chatLinters:
  outlineFileBacked:
    enabled: true
  outlineDepth:
    enabled: true
```

`lintChatOutbound` in `shared/chat-linters.mjs` checks for a source file
first, then flags flat lists. A failure supplies the warning text. A single
item or prose-heavy message passes the depth check. Unmarked chat has no
length or shape checks.

## Verification

The local path tests in `mcp-server/chat-local-path-check.test.mjs` inspect
the outgoing body and uploaded chips. The chat tests in `test/` exercise
server history and the full MCP response with the WebSocket transport.
