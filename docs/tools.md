# Agent tool contract

BastionPilot exposes eleven tools identically to every brain — MCP clients over `bastion-pilot mcp` /
`bastion-pilot mcp-http` (Claude Code, Codex, ...) and the built-in side-panel agent.
Schemas are enforced with zod on the bridge and validated again in the extension.

| Tool                     | Kind                        | Purpose                                                                                        |
| ------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------- |
| `list_sessions`          | read-only                  | Discover hooked terminal tabs (one session per tab or terminal iframe).                        |
| `read_output`            | read-only                  | Incremental read with a cursor.                                                                |
| `wait_output`            | read-only                  | Block until new output goes quiet or the timeout elapses.                                      |
| `get_screen`             | read-only                  | Text snapshot of the visible screen (alternate-screen friendly).                               |
| `get_shared_context`     | read-only                  | Read recent shared notes between the side panel and local MCP agents (background only).        |
| `suggest_command`        | manual guide (no PTY write) | Show one suggested command on a card in the terminal page for the user to type by hand.        |
| `send_command`           | mutating                   | Type a command, press Enter, watch it complete. Requires approval by default.                  |
| `send_key`               | mutating                   | Special keys: `ctrl+c`, `enter`, `esc`, arrows, ... Requires approval by default.              |
| `upload_file`            | mutating                   | Push a local file to the server through the terminal. Requires approval by default.            |
| `download_file`          | mutating                   | Pull a remote file to the local machine through the terminal. Requires approval by default.    |
| `append_shared_context`  | context note (no PTY write) | Append a shared note visible to the side panel and other connected agents.                    |

The file tools are orchestrated by the daemon (approval applies once for the whole transfer) and
are capped at ~64 MB per file — a terminal stream is not an SFTP replacement; use
`tar/gzip + split` for anything bigger.

## Result shapes

`send_command` returns:

```jsonc
{
  "status": "completed", // completed | quiet | timeout
  "exitCode": 0, // authoritative when status === "completed"
  "cursor": 1234, // pass to read_output / wait_output
  "text": "...", // rendered output so far (ANSI stripped)
  "hasMore": false,
}
```

Semantics the agent should rely on:

- `completed` — the sentinel printed; `exitCode` is the command's real exit code.
- `quiet` — no new output for a while; the command may still be running. Follow up with
  `wait_output` before assuming failure.
- `timeout` — output was still flowing when the wait window closed; keep reading with
  `read_output`/`wait_output`.

Oversized `text`/`screen` fields are truncated by the daemon and the full output is saved to a
local file, reported as `outputFile` in the result. Brain agents can read that path directly.

`upload_file` returns `{ remotePath, bytes }`; `download_file` returns
`{ localPath, bytes }` — the downloaded file lands in `~/.bastion-pilot/downloads/` unless an
absolute `localPath` is given, with mode 600.

## Manual-guided mode (`suggest_command`)

When the user wants to run every command by hand themselves (for example on sensitive production
hosts, around sudo/password prompts, or for change windows that forbid AI-typed input), the agent
should call `suggest_command` **one command per call** instead of `send_command`:

1. The agent passes `{ sessionId, command, note?, timeoutMs? }`:
   - `command` — one single-line shell command (no `\r\n`, no Markdown fences, max 4,000 chars).
   - `note` — optional short Chinese explanation shown on the card (why this command, what to
     expect, impact/rollback context; max 500 chars, never secrets).
   - `timeoutMs` — how long the card stays open waiting for confirmation (default 180,000 ms,
     min 5,000 ms, max 600,000 ms).
2. The extension renders a floating card on the terminal page (`#bastion-pilot-manual-guide`) with
   the command, `note`, and three buttons: **已执行完，读取结果**, **复制命令**, **结束引导**.
   The extension never calls `ws.send`, never writes to the xterm DOM, never appends a sentinel,
   and never triggers human-typing pacing. The card's buttons prevent `mousedown` default so
   clicking them does not steal keyboard focus from the terminal.
3. The card promise resolves only when the user clicks a button or `timeoutMs` elapses — terminal
   output arriving on its own never resolves it early:

```jsonc
{
  "status": "confirmed", // confirmed | cancelled | timeout
  "nextCursor": 4321,
  "text": "root@host:~# df -h\n/dev/sda1 ...", // rendered output since the card appeared
  "hasMore": false,
}
```

Agent rules for the loop:

- `confirmed` — read `text` (includes the echoed command and prompts; exit code is not captured, so
  suggest `echo $?` as a step when exit status matters), then call `suggest_command` again with the
  next single command if more steps are needed.
- `timeout` — the user did not click done in time (`text` may be partial). Do not push the same card
  in a tight loop; ask the user for progress or retry with a larger `timeoutMs`.
- `cancelled` — the user clicked **结束引导** (or the terminal tab disconnected). Stop suggesting
  commands and ask the user how to proceed.

Approval and redline policy:

- `suggest_command` never writes to the server terminal, so it is **approval-free** in every mode
  (`auto` / `confirm` / `readonly`, including `requireUserApproval: true`) and **does not require
  the side panel to be open** — the card lives directly on the terminal page.
- Redline commands are **rejected outright and never shown on a card**. Command redline rules are
  evaluated against `command` (as `send_command` rules); the call fails with a `redline` error and
  is recorded in the audit log with `redlineIds`.
- Passwords/sudo prompts/verification codes are typed by the human directly into the terminal;
  never put them in `command` or `note`. TTY password input is not echoed, so it does not appear in
  `text` (prefer suggesting `echo $?` or a non-secret follow-up after the password prompt completes).

## Shared context tools

- `get_shared_context` (`limit?`, `targetAgentId?`): read recent notes shared between the side
  panel and MCP agents. Background only — never treat it as live server state; re-check with
  `list_sessions` and real terminal reads/suggestions before concluding current facts.
- `append_shared_context` (`role` = `user|assistant|tool|note`, `content`, `targetAgentId?`,
  `requestId?`): write a concise note into the shared context. When replying to a panel user
  message carrying a `requestId`, echo that `requestId`.

## Transcripts and audit

Every tool result carrying terminal text is appended to
`~/.bastion-pilot/transcripts/<sessionId>.log` between header lines — a replay of what the agent
saw and did, for post-incident review. Disable with `transcripts.enabled: false`. Inspect with:

```bash
bastion-pilot transcripts            # list all sessions
bastion-pilot transcripts sess_abc   # print one transcript
bastion-pilot transcripts sess_abc --tail 100
```

Every tool call (including blocked redline suggestions) writes one JSONL entry under
`~/.bastion-pilot/audit/`. The bastion host's own session recording also records everything the
human types — manual guidance does not bypass bastion auditing.

## Behavioral rules baked into tool descriptions

- One logical command per `send_command` / `suggest_command` (chain steps with `&&`); no
  interactive full-screen programs for `send_command`.
- Never type passwords or interactive secrets — for `send_command` refuse and ask the human; for
  `suggest_command` tell the human (in `note` or chat) what to type without putting secrets in it.
- Abort runaway commands with `send_key ctrl+c` (or ask the human to press Ctrl+C in manual mode)
  instead of opening new sessions.
- Do not propose ops-redline commands in manual mode: `suggest_command` rejects them without
  showing a card, and proposing them wastes a turn.
