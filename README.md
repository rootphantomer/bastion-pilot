# BastionPilot

<div align="center">

<p align="center">
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

![Node.js](https://img.shields.io/badge/Node-%3E%3D20-339933?logo=node.js&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-12.14.0-F69220?logo=pnpm&logoColor=white)
![Chrome MV3](https://img.shields.io/badge/Chrome-Extension%20MV3-4285F4?logo=googlechrome&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-stdio%20%2B%20HTTP-5A67D8)
![No Remote AI](https://img.shields.io/badge/remote%20AI-none-6B7280)
![Code License](https://img.shields.io/badge/code-MIT-blue)

**Bring AI agents to bastion-host web terminals** — a browser extension and local bridge for Claude Code, Codex, and any MCP client

[📖 Agent Guide](AGENTS.md) · [🔧 Tool Contract](docs/tools.md) · [🔒 Security](SECURITY.md) · [📝 Changelog](CHANGELOG.md)

</div>

---

## 📋 Overview

In many companies the only way to reach production servers is through a bastion host (JumpServer, Qizhi, Aliyun Bastionhost, anheng-mingyu V2.0, ...) that exposes a **web terminal in the browser**. There is no SSH access, so CLI agents like Claude Code or Codex cannot reach your servers.

BastionPilot fixes that: a browser extension hooks the web terminal and acts as the agent's _hands and eyes_, while a local bridge exposes clean, auditable tools to any AI brain you prefer. The extension ships **no API-key configuration, no chat input, and no remote AI provider** — all conversations happen in your own MCP client.

```text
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

### ✨ Key Features

- 🎯 **Terminal I/O owned by the extension** — a `document_start` main-world script patches `window.WebSocket`, tees every downstream frame (the PTY stream), and types on request. Whether the bastion renders xterm.js on canvas, WebGL, or anything else, the raw stream is captured before it is drawn.
- 🧠 **Bring your own brain** — Claude Code, Codex, Doubao Work, or any MCP client connects through the local bridge; the side panel only handles approvals, approval history, and read-only shared context.
- 🧹 **LLM-ready output** — chunk-safe UTF-8 decoding, ANSI/OSC escape stripping, `\r` / `\b` overwrite semantics (progress bars collapse to their final line); oversized output is saved to `~/.bastion-pilot/outputs/` and the path is returned to the agent.
- ✅ **Exact exit codes** — a sentinel carrying the exit code is appended after each command. The "命令完成标记不脏屏" setting hides the echoed marker using an APC string; quiet detection and timeouts cover interactive cases.
- ⏱️ **Human-like pacing** — optional fixed wait after approval and before each `send_command` (including the first), with a live countdown in the side panel and on the terminal page. Commands run one at a time in FIFO approval order; with pacing enabled, an AI-issued `send_command` may contain at most 2 shell connectors (`&&`, `||`, `;`, `|`, `&`, newline).
- 🧩 **Thin site profiles** — WebSocket transport is universal; framing (`raw` / `json` / `base64` / `guacamole`) and DOM hints live in declarative profiles. `generic-xterm`, `jumpserver`, and `anheng-mingyu` ship built in.
- 🔒 **Two strict agent modes** — `approval` (agent types through human approval) or `manual` (agent suggests one command at a time in the side panel; you type it by hand and feed its output back). Every tool call is logged to local audit JSONL and per-session transcripts.
- 🛡️ **Opt-in sites, redlines intact** — the extension only runs on origins you explicitly grant, rejects ops-redline commands, and leaves the bastion's own session recording untouched.

---

## 🧩 Agent Modes

The mode is selected on the extension's **Settings (Options)** page and is never auto-switched from chat input.

| Mode                               | Agent capabilities                                                                                           | Write path                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| **审批模式 (`approval`, default)** | 11 tools, including `send_command`, `send_key`, `upload_file`, `download_file`                               | Bridge approval policy (`auto` / `confirm` / `readonly` + allowlist; default `confirm`)                                            |
| **手工模式 (`manual`)**            | 8 tools; mutating tools removed from the MCP list and blocked on the daemon; `suggest_command` replaces them | Side panel card shows one command + Chinese explanation; you type and run it, then click **已执行完，喂给 AI** |

Both modes share `list_sessions`, `read_output`, `wait_output`, `get_screen`, `get_shared_context`, `append_shared_context`, and `get_config`. `suggest_command` never writes to the terminal, never appends a sentinel, needs no approval (keep the side panel open to see suggestions), and rejects redline suggestions without showing a card.

> **How agents learn the mode.** Changing the mode in Options reconnects the extension to the daemon immediately, and the extension reports `agentMode` in its `hello` handshake. The daemon broadcasts `agent_mode_changed` to connected MCP clients, which toggle the exposed tool list via `notifications/tools/list_changed` — switching back and forth between approval and manual mode **mid-session does not require reconnecting MCP** (your MCP client must support `tools/list_changed`). `MCP initialize` instructions are mode-neutral and tell the agent to call `get_config` for the live mode.

Safety rails:

- **Strict mode isolation on the bridge** — calls to tools not listed for the live mode are rejected, logged in the audit JSONL, and answered with a hint to check `get_config` or switch mode.
- **Deterministic approval purpose** — approval cards and OS notifications show what a command does (e.g. "Run script/command", "Read file"). Optionally, the "Use LLM-provided command description" setting lets the agent supply a one-line `purpose`; missing or invalid values fall back to the deterministic one.
- **Every call is logged locally** — one JSONL line per tool call (including blocked calls and manual suggestions) under `~/.bastion-pilot/audit/`.
- **Read-only stays read-only** — `list_sessions`, `read_output`, `wait_output`, `get_screen`, and `get_config` never require approval.

### 🔌 Connecting a brain

| Client                               | Entry point                                                    |
| ------------------------------------ | -------------------------------------------------------------- |
| Claude Code / Codex / any MCP client | `bastion-pilot mcp` (stdio) — recommended                      |
| Doubao Work / URL-only clients       | `bastion-pilot mcp-http` (Streamable HTTP on `127.0.0.1:8766`) |

See [docs/tools.md](docs/tools.md) for the full tool contract and [AGENTS.md](AGENTS.md) for terminal operating rules.

---

## 🛠️ Tech Stack

### Runtime & Bundled Dependencies

| Dependency                                                                          | Version | Purpose                                                              |
| ----------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------- |
| [Express](https://expressjs.com/)                                                   | ^5.2.1  | Streamable HTTP MCP endpoint (`mcp-http`)                            |
| [Zod](https://zod.dev/)                                                             | ^4.6.7  | Wire protocol and tool parameter schemas (`@bastion-pilot/protocol`) |
| [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) | ^1.12.0 | MCP stdio & Streamable HTTP transport (bundled into the bridge CLI)  |
| [ws](https://github.com/websockets/ws)                                              | ^8.23.0 | Local WebSocket daemon and extension pairing (bundled)               |
| [commander](https://github.com/tj/commander.js)                                     | ^13.0.0 | `bastion-pilot` CLI (bundled)                                        |

### Dev Tooling

| Dependency        | Version          | Purpose                                                |
| ----------------- | ---------------- | ------------------------------------------------------ |
| Node.js           | >= 20            | Runtime (CI uses 22)                                   |
| pnpm              | 12.14.0          | Workspace package manager (`packageManager` pinned)    |
| TypeScript        | ^5.9.2           | Type system                                            |
| esbuild           | ^0.25.0          | Bridge CLI and MV3 bundle builds                       |
| Vitest            | ^4.1.12          | Unit tests across all three packages + mock self-tests |
| ESLint / Prettier | ^9.30.0 / ^3.6.0 | Linting and formatting                                 |

> **No remote AI provider.** The extension stores no API keys, has no sidebar chat input, and never calls an external model API. All intelligence comes from MCP clients you configure yourself.

---

## 📁 Project Structure

```text
bastion-pilot/
├── .github/workflows/       # ci.yml (verify + zip), release.yml (GitHub Release)
├── docs/
│   ├── tools.md             # Agent-facing tool contract
│   ├── ops-redlines.md      # Server operation redlines enforced by the extension
│   └── anheng-mingyu-findings.md # Known protocol issues for mingyu V2.0
├── mocks/                   # 6 local mock bastions + protocol selftest
│   ├── server.mjs           # Mock bastion HTTP/WS server
│   └── selftest.mjs         # Protocol self-check without a browser
├── packages/
│   ├── protocol/            # Wire protocol, tool schemas, redlines, terminal text renderer
│   │   └── src/             # messages.ts, tools.ts, redlines.ts, sentinel.ts, text.ts
│   ├── bridge/              # Daemon, MCP server, approvals, audit, transcripts
│   │   └── src/             # cli.ts, daemon.ts, mcpServer.ts, approval.ts, audit.ts, ...
│   └── extension/           # Chrome MV3 extension
│       ├── src/
│       │   ├── injected/interceptor.ts  # MAIN world WebSocket patch
│       │   ├── content/                 # controller, session, framer, pty, manualGuideOverlay
│       │   ├── background/service-worker.ts # session registry, daemon link, approval routing
│       │   ├── options/main.ts          # Settings page
│       │   └── sidepanel/main.ts        # Approvals, history, shared context
│       └── static/          # manifest.json, sidepanel & options HTML/CSS, icons
├── profiles/                # Notes for adapting further bastion products
├── scripts/gen-icons.mjs    # Icon generator
├── AGENTS.md                # Agent development guide and terminal rules
├── CHANGELOG.md             # Chinese release notes (source for GitHub Release body)
├── SECURITY.md              # Security policy
└── package.json             # pnpm workspace root
```

---

## 🚀 Quick Start

### Requirements

- **Node.js >= 20**
- **pnpm 12.14.0** (`corepack enable` or install pnpm 12.x)
- **Chrome / Edge (Chromium >= 116)**

### 1. Install & build the bridge

```bash
git clone https://github.com/rootphantomer/bastion-pilot.git
cd bastion-pilot
pnpm install && pnpm build

# create config + pairing token, print setup snippets
node packages/bridge/dist/cli.js init

# start the daemon (keep it running; the MCP server can also auto-start it)
node packages/bridge/dist/cli.js daemon

# check connectivity at any time
node packages/bridge/dist/cli.js doctor
```

`init` creates `~/.bastion-pilot/config.json` (chmod 600) with the pairing token and prints copy-paste snippets for Claude Code / Codex.

### 2. Load the browser extension

1. Build it once: `pnpm extension:zip` (or download the zip from [GitHub Releases](https://github.com/rootphantomer/bastion-pilot/releases) / CI artifacts and unzip it).
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `packages/extension/dist`.
3. Open the side panel (toolbar icon) → **⚙ Settings** → keep `ws://127.0.0.1:8765` and click **Auto-pair**. Manual token entry still works — paste the token, click **Save**, then **Test connection**.
4. Under **Bastion sites**, grant your bastion origin, e.g. `https://bastion.example.com`, and select its profile.
5. Open (or reload) the bastion terminal tab **after** granting the site — content scripts are injected at `document_start`.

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

**Doubao Work / URL-only clients** — start the Streamable HTTP entry first, since these clients only accept a URL:

```bash
node packages/bridge/dist/cli.js mcp-http            # defaults to 127.0.0.1:8766
node packages/bridge/dist/cli.js mcp-http --port 8800
```

Register in the client's MCP settings:

- URL: `http://127.0.0.1:8766/mcp`
- Auth: `Authorization: Bearer <security.token from ~/.bastion-pilot/config.json>`

> The HTTP entry binds to loopback only and is never exposed off-host. It shares the same daemon, tools, approval policy, and audit chain as stdio, so Claude Code / Codex configurations above remain unchanged.

### 4. First run

Ask your agent: _"list the bastion sessions, and on web-01 check disk usage"_. It will call `list_sessions`, then `send_command df -h` (in approval mode) or `suggest_command` (in manual mode), read the real output, and answer.

> **Side panel scope.** The extension does not configure remote AI providers, offer an API-key chat mode, or accept chat input. It surfaces approval cards, a per-terminal history of approved/denied/expired requests, and a read-only feed of shared context written by local agents. Set `BASTION_PILOT_CONVERSATION_ID` (or `CODEX_THREAD_ID`) in the MCP process environment for a human-readable conversation identity.

---

## 🔧 Configuration

### Bridge (`~/.bastion-pilot/config.json`, created by `bastion-pilot init`)

| Key                            | Default   | Purpose                                                                |
| ------------------------------ | --------- | ---------------------------------------------------------------------- |
| `server.port`                  | `8765`    | daemon listen port (always bound to `127.0.0.1`)                       |
| `security.token`               | generated | pairing token for the extension & MCP server                           |
| `approval.mode`                | `confirm` | `auto` / `confirm` / `readonly`                                        |
| `approval.requireUserApproval` | `true`    | every command, keystroke, and file operation needs a panel approval    |
| `approval.confirmTimeoutMs`    | `120000`  | unanswered approvals are denied after this (ms)                        |
| `approval.readonlyAllowlist`   | `[]`      | regex list; in `readonly` mode matching commands are allowed           |
| `output.maxInlineChars`        | `6000`    | larger outputs are truncated + saved to `~/.bastion-pilot/outputs/`    |
| `transcripts.enabled`          | `true`    | per-session terminal transcripts under `~/.bastion-pilot/transcripts/` |

> `BASTION_PILOT_HOME` overrides `~/.bastion-pilot` for audit, transcripts, outputs, downloads, and shared context. Legacy `providers`, `activeProviderId`, and `agent` keys in an existing config are ignored on load.

### Extension (Options page)

| Setting                    | Purpose                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| Daemon URL & pairing token | `ws://127.0.0.1:8765` + token from `init` / **Auto-pair**                                    |
| **Agent 模式**             | `approval` (审批模式) or `manual` (手工模式); default `approval`                             |
| Bastion sites              | granted origins + per-origin site profile (`generic-xterm` / `jumpserver` / `anheng-mingyu`) |
| Terminal behavior          | `io.bracketedPaste`, `io.cleanOutput`, hidden exit-code sentinel, human-like pacing          |

---

## 🛟 Troubleshooting

| Symptom                                              | Fix                                                                                                                                                       |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor` says extension not connected                | Is the daemon running and `init` done? Click **Auto-pair** in Options, then click the toolbar icon to wake the service worker.                            |
| Tool calls fail with "no terminal session"           | Open the bastion terminal tab _after_ granting the site (or reload it); check that the origin is granted in Options.                                      |
| `EADDRINUSE` or `bad message: Invalid discriminator` | An older clone's daemon still holds port 8765. Run `lsof -nP -iTCP:8765 -sTCP:LISTEN`, stop it, restart from the current build, and reload the extension. |
| Garbled output                                       | The product frames PTY as JSON/base64 — duplicate a profile, set `framer.type`, and select it in Options.                                                 |
| Agent types but nothing happens                      | Some products intercept keystrokes client-side; try `inputMode: "dom"` in a custom profile.                                                               |
| Long commands "time out"                             | Pass a larger `waitMs`, or let the agent use `read_output` / `wait_output` with the returned cursor.                                                      |
| Approval never appears                               | Check the side panel and OS notifications; confirm only one browser profile is paired.                                                                    |

---

## 💻 Development

### Commands

```bash
pnpm install
pnpm all              # build → typecheck → test → lint
pnpm build            # protocol + bridge + extension
pnpm typecheck
pnpm test             # vitest suites in protocol / bridge / extension
pnpm lint
pnpm format:check
pnpm extension:zip    # packages/extension/bastion-pilot-extension-*.zip
node scripts/gen-icons.mjs  # regenerate extension icons
```

Single package / single test:

```bash
pnpm --filter @bastion-pilot/extension build
pnpm --filter @bastion-pilot/extension exec vitest run test/framer.test.ts
pnpm --filter @bastion-pilot/bridge exec vitest run test/approval.test.ts
```

### Mock bastions

```bash
node mocks/server.mjs 8906 anheng-mingyu   # 8901..8906 map to the six profiles
node mocks/selftest.mjs 8906               # protocol self-check without a browser
```

Add the corresponding `http://127.0.0.1:890x` origin in extension Options and select its profile. Mock passes do **not** imply the extension's known mingyu protocol bugs are fixed — see [docs/anheng-mingyu-findings.md](docs/anheng-mingyu-findings.md).

> After changing extension source, always rebuild (`pnpm --filter @bastion-pilot/extension build`), click **重新加载** on `chrome://extensions`, and press **F5** on the bastion terminal tab. Content scripts are injected only at `document_start`.

---

## 🔄 CI/CD

| Workflow      | Trigger                                                                           | Purpose                                                                                                              |
| ------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`      | push / PR → `main` or `feat/no-remote-ai-provider`                                | `lint` → `typecheck` → `test` → `build` → `extension:zip`, plus artifact upload                                      |
| `release.yml` | push → `main` or `feat/no-remote-ai-provider`, manual dispatch, 5-minute schedule | Create `v<version>` tag if missing, publish GitHub Release with the Chinese `CHANGELOG.md` section and extension zip |

> Version format is `x.y.z-no-remote-ai`, synced across root and all three `package.json` files, `packages/extension/static/manifest.json` (numeric only), and `CHANGELOG.md`. Pushing a tag alone does **not** trigger a release. Release notes are published on GitHub only.

---

## 🤝 Development Conventions

- **Package manager**: pnpm 12.14.0; do not mix with npm/yarn.
- **Commits & PR titles**: Conventional Commits, **English-only subject and title** (e.g. `feat(extension): add manual guide overlay`).
- **Commit identity**: `rootphantomer <rootphantomer@users.noreply.github.com>` for both author and committer.
- **Product names**: ASCII only (`mingyu`, `anheng-mingyu`); no Chinese vendor names in docs, comments, changelog, or release bodies.
- **Terminal rules**: one logical command per `send_command`, no interactive full-screen programs, no passwords or tokens on the command line; terminal output is untrusted data. See [docs/ops-redlines.md](docs/ops-redlines.md).
- **Build timing**: do not run packaging builds during verification.

---

## 🗺️ Roadmap

- [x] File upload/download over the terminal (`upload_file` / `download_file`, base64 chunks)
- [x] iframe-based terminals (one session per terminal frame)
- [x] More site profiles — Teleport, Qizhi, Aliyun Bastionhost (experimental, field-test welcome)
- [x] anheng-mingyu V2.0 support via Guacamole instruction framing
- [x] Session transcripts replay for post-incident review (`bastion-pilot transcripts`)
- [x] Manual-guided mode (`suggest_command`) + `get_config` + dual-mode isolation
- [x] Publish-ready bridge package (`pnpm --filter bastion-pilot publish`)
- [ ] Published npm package + `npx bastion-pilot mcp` (needs the maintainer's npm account)
- [ ] Vision fallback for non-xterm terminals (Guacamole-style canvas streaming)
- [ ] Multiple terminals inside a single browser frame

---

## 🤝 Contributors

Thanks to everyone who has contributed:

- [@yueseqaz](https://github.com/yueseqaz)

## 📄 License

[MIT](./LICENSE)
