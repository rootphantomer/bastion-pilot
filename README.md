# BastionPilot

[![CI](https://github.com/rootphantomer/bastion-pilot/actions/workflows/ci.yml/badge.svg)](./.github/workflows/ci.yml)
[中文文档](./README.zh-CN.md)

**Bring AI agents to bastion-host web terminals.**

> AI agents: read [AGENTS.md](./AGENTS.md) for MCP setup and the tool contract.

In many companies the only way to reach production servers is through a bastion host (JumpServer,
Qizhi, Aliyun Bastionhost, Anheng Mingyu V2.0, ...) that exposes a **web terminal in the browser**.
There is no SSH access, so CLI agents like Claude Code or Codex cannot reach your servers.
BastionPilot fixes that: a browser extension hooks the web terminal and acts as the agent's _hands
and eyes_, while a local bridge exposes clean, auditable tools to any AI brain you prefer.

```
Claude Code / Codex            Side panel
   (MCP stdio)                       │
        │                            │ shared context
        ▼                            ▼
┌─────────────────────────────────────────────┐
│            local bridge (daemon)             │
│  MCP server │ shared context │ approvals │   │
│              │               │ audit log  │   │
└──────────────┬──────────────────────────────┘
               │ ws://127.0.0.1 + pairing token
               ▼
┌─────────────────────────────────────────────┐
│           browser extension (MV3)            │
│  MAIN world: WebSocket interception (I/O)    │
│  content controller: session + buffers       │
│  service worker: tool routing, approvals     │
└──────────────┬──────────────────────────────┘
               │ the page's own WebSocket
               ▼
   bastion web terminal (JumpServer / any xterm.js product)
```

## How it works

**The extension owns terminal I/O.** A main-world script injected at `document_start` patches
`window.WebSocket`, tees every downstream frame (the PTY stream) and can type into the terminal on
request. Whatever the bastion product renders — xterm.js on canvas, WebGL, anything — the raw
stream is captured before it is drawn.

**Every brain reaches it through the bridge.** Claude Code / Codex and other MCP clients talk to
the daemon's MCP server. The side panel is an approval, current-terminal approval-history and
read-only shared-context monitor: it has no chat input. The extension never configures or calls a
remote AI provider. Both paths funnel through the same tool executor, approval policy and audit
log.

**Output is made LLM-ready.** PTY bytes are decoded (UTF-8, chunk-safe), ANSI/OSC escape sequences
are stripped, `\r`/`\b` overwrite semantics are applied (progress bars collapse into their final
line), and oversized output is written to a local file whose path is returned to the agent — Claude
Code can then read the full file with its own tools.

**Exit codes resolve exactly once.** After typing a command, BastionPilot appends a sentinel that
carries the exit code. By default the marker is visible; enable “命令完成标记不脏屏” in the extension
settings to erase the echoed sentinel line and report the code inside an APC string (which
terminals consume without drawing). Quiet detection and timeouts back it up for interactive
situations.

**Pacing can look human.** The extension settings can add a fixed wait after approval and before
every `send_command` is typed (including the first), with a live countdown in the side panel and on
the terminal page. Commands are consumed one at a time in approval order (FIFO); `send_key`,
read-only tools and internal file-transfer staging commands are exempt. With human-typing pacing
enabled, an AI-issued `send_command` may contain at most 2 shell connectors (`&&`, `||`, `;`, `|`,
`&`, newline each count as 1; quoted and escaped characters do not count); exceeding the limit is
rejected immediately with the reason returned to the agent.

**Products reduce to thin profiles.** WebSocket transport is universal; framing (raw / JSON /
base64 / Guacamole) and DOM hints live in declarative site profiles. JumpServer and Anheng Mingyu
V2.0 ship built in; anything xterm.js-based works with the generic profile.

## What you get

| Brain                                | How to connect                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------- |
| Claude Code / Codex / any MCP client | `bastion-pilot mcp` (stdio) — recommended                                    |
| Doubao Work / URL-only clients       | `bastion-pilot mcp-http` (Streamable HTTP)                                   |
| Side panel                           | mode banner, shared context; approvals with command purpose in approval mode |

BastionPilot has two explicit **agent execution modes**, selected on the extension's Settings
(Options) page and never auto-switched from chat input:

- **审批模式 (approval, default)** — the original behavior. Agents may call `send_command`,
  `send_key`, `upload_file`, `download_file` and `suggest_command` is unavailable; mutating tools
  go through the bridge approval policy (`auto` / `confirm` / `readonly` + allowlist, default
  `confirm`).
- **手工模式 (manual)** — agents cannot type into the terminal at all. The mutating tools above
  are removed from the MCP tool list and also blocked on the daemon. Instead the agent calls
  `suggest_command` one command at a time: a floating card on the terminal page shows the command
  and a Chinese explanation, you type and run it by hand, then click **已执行完，读取结果**.
  The agent receives that output and proposes the next command. `suggest_command` never writes
  to the terminal, never appends a sentinel, needs no approval and no open side panel, and rejects
  ops-redline suggestions outright without showing a card.

Both modes share the read-only/context tools: `list_sessions`, `read_output`, `wait_output`,
`get_screen`, `get_shared_context`, `append_shared_context`, plus `get_config` (returns the
active mode, approval policy and tool list). Approval mode exposes 11 tools; manual mode exposes
8 tools — see [docs/tools.md](./docs/tools.md) for the full contract. Every tool result is also
appended to per-session transcripts for post-incident review (`bastion-pilot transcripts`).

**How agents learn the mode.** Changing the mode in Options reconnects the extension to the daemon
immediately, and the extension reports `agentMode` in its `hello` handshake. When an MCP client
connects (`bastion-pilot mcp` stdio or `mcp-http` per HTTP session), the MCP server reads the mode
from the daemon and builds both the MCP tool list and the session instructions (`MCP initialize`
instructions) for that mode, so the agent knows which mode it is in before its first tool call.
Switching modes **mid-session** requires reconnecting the MCP session in your client (or starting
a new MCP session): an existing session keeps the tools and instructions it connected with, while
the daemon enforces the latest live mode on every tool call. `get_config` is callable in both
modes when an agent needs to re-check the current setting.

Safety rails:

- **Strict mode isolation on the bridge.** Even if a client or model tries to call a tool not
  listed for the current mode, the daemon rejects it, logs the block in the audit JSONL and tells
  the model to reconnect or use the mode-appropriate tool.
- **Approval in approval mode.** Modes `auto` / `confirm` / `readonly` + allowlist are enforced on
  the bridge for approval-mode mutating tools. Default is `confirm` + `requireUserApproval: true`:
  each mutating command waits for your click (side panel or OS notification). Approval cards and
  notifications include a deterministic description of the command's purpose (e.g. “Run
  script/command”, “Read file”). Optionally, the extension's "Use LLM-provided command
  description" setting lets the calling LLM supply a one-line `purpose` with each tool call;
  invalid or missing descriptions fall back to the deterministic one.
- **Every call is logged locally.** One JSONL line per tool call (including blocked calls and
  manual suggestions) under `~/.bastion-pilot/audit/`.
- **Read-only stays read-only.** `list_sessions`, `read_output`, `wait_output`, `get_screen` and
  `get_config` never require approval. In manual mode, `suggest_command` also never writes to the
  terminal — except that redline suggestions are refused.
- **Sites are opt-in.** The extension only runs on origins you explicitly grant in its options.
- **Your compliance story is unchanged.** The bastion's own session recording keeps recording —
  in approval mode BastionPilot types like a human; in manual mode you type every command yourself.

## Quickstart

### 1. Bridge (local daemon + MCP server)

Requires Node.js ≥ 20.

```bash
git clone https://github.com/yueseqaz/bastion-pilot.git
cd bastion-pilot
pnpm install && pnpm build

# create config + pairing token, print setup instructions
node packages/bridge/dist/cli.js init

# start the daemon (keep it running; the MCP server can also auto-start it)
node packages/bridge/dist/cli.js daemon

# check connectivity at any time
node packages/bridge/dist/cli.js doctor
```

`init` creates `~/.bastion-pilot/config.json` (chmod 600) containing the pairing token, and prints
the token plus copy-paste snippets for Claude Code / Codex.

### 2. Browser extension

Chrome / Edge (Chromium ≥ 116):

1. Build it once: `pnpm --filter @bastion-pilot/extension build` (or grab the zip from GitHub
   Releases / CI artifacts and unzip it).
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, select
   `packages/extension/dist`.
3. Open the BastionPilot side panel (click the toolbar icon) → **⚙ Settings** → keep the daemon
   URL (`ws://127.0.0.1:8765`) and click **Auto-pair**; the token is fetched from the local daemon.
   Manual entry still works — paste the token and click **Save** → **Test connection**.
4. Under **Bastion sites**, grant access to your bastion origin, e.g.
   `https://bastion.example.com`.

### 3. Wire up a brain

**Claude Code**

```bash
claude mcp add bastion-pilot -- node /absolute/path/to/bastion-pilot/packages/bridge/dist/cli.js mcp
```

**Codex CLI** — add to `~/.codex/config.toml`:

```toml
[mcp_servers.bastion-pilot]
command = "node"
args = ["/absolute/path/to/bastion-pilot/packages/bridge/dist/cli.js", "mcp"]
```

**Doubao Work / other URL-only clients** — these clients do not spawn a local stdio subprocess and
can only connect to an MCP endpoint, so start the Streamable HTTP entry first:

```bash
node packages/bridge/dist/cli.js mcp-http            # defaults to 127.0.0.1:8766
node packages/bridge/dist/cli.js mcp-http --port 8800
```

Then register it in that client's MCP / connector settings:

- URL: `http://127.0.0.1:8766/mcp`
- Auth: `Authorization: Bearer <security.token from ~/.bastion-pilot/config.json>`

Doubao Work's MCP backend supports both Streamable HTTP and legacy HTTP+SSE, but only exposes URL
registration to users — not a local command — which is why this path exists. It shares the same
daemon, tools, approval and audit chain as the stdio entry: once `mcp-http` is running, add the
connector once and the agent in that client can drive your bastion terminals.

The HTTP entry binds to loopback only and is never exposed off-host; the stdio entry is untouched,
so Claude Code / Codex keep using the configuration above.

Then, in your agent, ask something like: _"list the bastion sessions, and on web-01 check disk
usage"_. The agent will call `list_sessions`, then `send_command df -h`, read the output, and
answer — subject to your approval mode.

**Approval and context side panel** — the extension does not configure remote AI providers, offer
an API-key chat mode, or accept chat input. Talk to Claude Code / Codex in their own clients with
the `bastion-pilot mcp` server configured. The side panel surfaces approval cards, a per-terminal
history of approved/denied/expired requests, and a read-only feed of shared context written by
local agents; set `BASTION_PILOT_CONVERSATION_ID` (or `CODEX_THREAD_ID`) in the MCP process
environment for a human-readable conversation identity. Every agent uses the same terminal,
approval and audit path.

## Configuration

`~/.bastion-pilot/config.json` (created by `bastion-pilot init`):

| Key                            | Default   | Meaning                                                                      |
| ------------------------------ | --------- | ---------------------------------------------------------------------------- |
| `server.port`                  | `8765`    | daemon listen port (always bound to `127.0.0.1`)                             |
| `security.token`               | generated | pairing token for the extension & MCP server                                 |
| `approval.mode`                | `confirm` | `auto` / `confirm` / `readonly`                                              |
| `approval.requireUserApproval` | `true`    | every command, keystroke and file operation needs an explicit panel approval |
| `approval.confirmTimeoutMs`    | `120000`  | unanswered approvals are denied after this                                   |
| `approval.readonlyAllowlist`   | `[]`      | regex list; in `readonly` mode matching commands are allowed                 |
| `output.maxInlineChars`        | `6000`    | larger outputs are truncated + saved to a file                               |
| `transcripts.enabled`          | `true`    | per-session terminal transcripts under `~/.bastion-pilot/transcripts/`       |

BastionPilot no longer ships a daemon built-in chat/agent loop: all conversations happen in
external MCP clients (Claude Code, Codex, Doubao Work, ...). Legacy `providers`, `activeProviderId`
and `agent` keys in an existing `config.json` are ignored on load.

Extension-side settings (options page): daemon URL, pairing token, **Agent 模式**
（审批模式 `approval` / 手工模式 `manual`, default `approval`), granted origins, the site profile
per origin (`generic-xterm` / `jumpserver` / `anheng-mingyu`), terminal behavior switches, and the
optional human-like command delay. The extension stores no remote AI provider credentials.

## Troubleshooting

| Symptom                                    | Fix                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `doctor` says extension not connected      | Is the daemon running and `init` done? Click **Auto-pair** in options (or paste the token manually), then click the toolbar icon to wake the service worker. |
| Tool calls fail with "no terminal session" | Open the bastion terminal tab _after_ granting the site (or reload it). Check the origin was granted in options.                                             |
| Garbled output                             | Your product frames the PTY as JSON/base64 — duplicate a profile and set `framer.type`, then select it in the options page.                                  |
| Agent types but nothing happens            | Some products intercept keystrokes client-side; try `inputMode: "dom"` in a custom profile.                                                                  |
| Long commands "time out"                   | They don't fail — pass a larger `waitMs`, or let the agent use `read_output`/`wait_output` with the returned cursor.                                         |
| Approval never appears                     | The daemon sends it to the extension; check the side panel and OS notifications, and confirm only one browser profile is paired.                             |

## Development

```bash
pnpm install
pnpm all        # build + typecheck + test + lint
pnpm test       # vitest suites in protocol / bridge / extension
pnpm --filter @bastion-pilot/extension zip   # release zip for the extension
node scripts/gen-icons.mjs                   # regenerate icons
```

Monorepo layout:

```
packages/protocol   shared wire protocol, tool contract, terminal text renderer
packages/bridge     daemon, MCP server, approvals, audit
packages/extension  MV3 extension (interceptor, controller, worker, panel, options)
profiles            docs for adapting further bastion products
```

See [docs/tools.md](./docs/tools.md) for the agent-facing tool contract and
[profiles/README.md](./profiles/README.md) for adding support for new bastion products.

## Security notes

See [SECURITY.md](./SECURITY.md). Short version: everything local is bound to `127.0.0.1` and
token-authenticated; config/audit/output files are `chmod 600`; approval policy is enforced
centrally; the bastion's own audit trail stays fully intact. **You are responsible for complying
with your company's policies** — including whether terminal output may be sent to a cloud LLM.

## Roadmap

- [x] File upload/download over the terminal (`upload_file` / `download_file`, base64 chunks)
- [x] iframe-based terminals (one session per terminal frame)
- [x] More site profiles — Teleport, Qizhi, Aliyun Bastionhost (experimental, field-test welcome)
- [x] Anheng Mingyu V2.0 (mingyu V2.0) bastion support via Guacamole instruction framing
- [x] Session transcripts replay for post-incident review (`bastion-pilot transcripts`)
- [x] npm publish-ready bridge package (`pnpm --filter bastion-pilot publish`)
- [ ] Published npm package + `npx bastion-pilot mcp` (needs the maintainer's npm account)
- [ ] Vision fallback for non-xterm terminals (Guacamole-style canvas streaming)
- [ ] Multiple terminals inside a single browser frame

## Contributors

Thanks to everyone who has contributed:

- [@yueseqaz](https://github.com/yueseqaz)

## License

[MIT](./LICENSE)
