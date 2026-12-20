# Antigravity CLI provider for OpenCode

[Русская версия](README.ru.md)

A server-side [OpenCode](https://opencode.ai) plugin that exposes the Antigravity CLI (`agy`) as a regular
model provider. Antigravity models appear in the standard model picker and work in an ordinary OpenCode chat:
you can switch between Antigravity and any other model in the same session without losing context.

It follows the same architecture as OpenCode's built-in Claude Agent provider: the CLI generates the reply,
while OpenCode keeps the chat history, runs every tool, enforces permissions and performs compaction.

> Unofficial. Not affiliated with Google or the OpenCode project.

## Features

- **Native picker integration.** Every `agy` model and effort level is listed under "Antigravity CLI".
- **Persistent sessions.** One long-lived `agy` process per chat, closed after 15 minutes of inactivity.
- **Disk recovery.** The ACP session survives process exit and service restarts and is resumed from disk.
- **Delta sync.** Only messages the CLI has not seen are sent, including turns made by other models.
  If history no longer matches (revert, edit, compaction, corrupted cache), the context is rebuilt from OpenCode.
- **OpenCode owns tools and permissions.** `agy` native tools are blocked. Tool calls go through OpenCode,
  are checked against your permission rules, and their results are returned to the waiting CLI.
- **No duplicate side effects.** A tool runs once in OpenCode. If the waiting process is lost, the turn
  continues from OpenCode history instead of re-running the tool.
- **Images.** PNG, JPEG, WebP and GIF attachments are passed as separate ACP blocks and kept across model
  switches.
- **Compaction.** Long transcripts are summarized in chunks without tools, then returned in OpenCode's
  summary template.

## How it works

```text
OpenCode Desktop / TUI
        │
OpenCode server ── plugin (this repo)
        │            ├─ provider + model list      ctx.provider.transform
        │            ├─ language model backend     ctx.aisdk.hook('sdk')
        │            ├─ request kind tagging       ctx.session.hook('model.request')
        │            └─ chat events (delete, stop) ctx.event.subscribe
        │
   bubblewrap sandbox ── agy acp ── MCP relay ── Unix socket ──► OpenCode tool loop
        │
   HTTPS allow-list (Google Cloud Code endpoints only)
```

1. On a primary chat step the plugin finds or starts the chat's `agy` process, or resumes its saved ACP session.
2. It compares a fingerprint of the confirmed history prefix with OpenCode's active messages and sends only the
   missing tail.
3. When the model wants a tool, the in-sandbox MCP relay holds the request. The plugin emits a standard
   tool call and ends the SDK step. OpenCode asks for permission, runs the tool, and the next step delivers the
   correlated result back to the held request, which is acknowledged before the turn continues.
4. Title generation and other side requests use separate one-shot processes and never touch the chat session.

## Security model

- `agy` runs under bubblewrap with a fresh network namespace, cleared environment, a temporary home and an
  empty read-only `/work`. The project directory is not mounted.
- Network access is limited to HTTPS tunnels to `daily-cloudcode-pa.googleapis.com`, `cloudcode-pa.googleapis.com`
  and `oauth2.googleapis.com` through a per-process Unix-socket proxy.
- The Antigravity OAuth token is mounted read-only. Only one chat's session data is writable.
- A PreToolUse hook denies every native operation. Only the OpenCode MCP server is allowed.
- Tool results are matched by tool call ID, name and arguments. Forged, duplicate or foreign results are rejected.
- Native ACP permission requests are never approved, except the verified hand-off to the relay.

## Requirements

- Linux with `bwrap` (bubblewrap) at `/usr/bin/bwrap`, `flock` and Python 3.
- OpenCode server 2.5.1 or newer (`@opencode/plugin` ^2.5.1).
- Antigravity CLI installed at `~/.local/bin/agy` and signed in (`agy login`), token at
  `~/.gemini/antigravity-cli/antigravity-oauth-token`. Tested with `agy` 1.6.1.
- The plugin activates only on Linux when both `~/.local/bin/agy` and `/usr/bin/bwrap` exist. Otherwise it stays
  disabled. It never runs `agy` outside the sandbox.

## Installation

1. Run the tests on the server:
   ```sh
   node --test test/*.test.ts            # unit tests
   LIVE_AGY=1 node --test test/*.test.ts # plus live tests against agy
   ```
2. Copy this directory to a stable location, for example `~/.local/share/opencode/agy-bridge`.
   Keep the whole package, including `inside.py`.
3. Back up `~/.config/opencode/opencode.json`, then add the absolute path to `plugins`:
   ```json
   { "plugins": ["/home/<user>/.local/share/opencode/agy-bridge"] }
   ```
   OpenCode reloads the config automatically, no restart needed.
4. Pick an "Antigravity CLI" model in the picker.

To update, replace the directory atomically (copy to a staging directory, then rename). To disable, remove the
entry from `plugins`.

## Data and limits

| Item | Value |
|---|---|
| Idle process lifetime | 15 minutes |
| Wait for a tool result | 10 minutes |
| Session cache | `$XDG_STATE_HOME/opencode/agy-bridge` (default `~/.local/state/opencode/agy-bridge`) |
| Cache cleanup | on chat deletion, and inactive entries older than 30 days |
| Text context per request | 184 KB (agy passes only about 191 KB of prompt text to the model). Long tool payloads are shortened first, then the oldest messages are omitted, keeping system rules and the first request. This affects the request only |
| Images per request | 28 MB Base64 |
| Declared model limits | 1M context (the window agy reports), 8k output |

The cache holds native Antigravity conversation data, including messages and images. Directories are `0700`,
metadata files `0600`, and metadata stores only fingerprints, IDs and status. To reset everything, disable the
plugin, wait for its processes to exit and delete the cache directory.

If a tool result could not be delivered into the running CLI, the turn stops with
`Antigravity tool delivery interrupted`. Check the actual result before continuing. Nothing is re-run
automatically.

## Re-test after upgrades

The plugin uses the OpenCode plugin API and the `agy` ACP protocol. After upgrading either, re-run the live tests,
including the permission denial and session recovery scenarios.

## License

MIT
