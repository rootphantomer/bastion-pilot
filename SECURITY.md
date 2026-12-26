# Security Policy

BastionPilot is a security-sensitive tool by design: it drives interactive sessions on production
servers. This document explains the threat model and the controls, and how to report issues.

## Threat model

| Asset                                         | Controls                                                                                                                                                                                                                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Daemon WebSocket                              | Bound to `127.0.0.1` only; every client must present the pairing token from `~/.bastion-pilot/config.json`.                                                                                                                                                                          |
| Pairing token                                 | Stored in `config.json` with mode `600` on POSIX hosts, created on first `bastion-pilot init`. Never logged. BastionPilot stores no remote AI provider keys.                                                                                                                     |
| Extension access                              | Strictly opt-in: content scripts are registered only for origins the user granted via `chrome.permissions` (options page). Revoking removes injection.                                                                                                                               |
| Agent execution mode                          | Selected explicitly on the extension Settings page (`approval` by default, or `manual`). MCP sessions are given only the tools of the mode read at connect time, and the daemon independently rejects every tool call not allowed in the current live mode. `suggest_command` exists only in manual mode and never writes to the PTY. |
| Tool execution                                | In `approval` mode, approval policy is enforced on the daemon for **every** brain: `readonly` (default-deny with allowlist), `confirm` (explicit per-command approval via side panel/notification, timeout = deny), `auto`. Manual-mode `suggest_command` calls matching ops-redline rules are rejected outright without showing a card. |
| Audit trail                                   | One JSONL line per tool call (including mode-blocked calls and rejected suggestions) in `~/.bastion-pilot/audit/` (time, source, tool, params, result, duration). The bastion host's own session recording is untouched.                                                              |
| Terminal output                               | Oversized outputs are truncated for the agent; full text is written to `~/.bastion-pilot/outputs/` with mode `600`. Where that output goes next is the local agent's decision (for example a cloud-backed Claude Code/Codex session); the extension itself makes no remote AI calls. |

## Residual risks (known, by design)

- In `auto` approval mode, a compromised or misguided AI brain can run arbitrary commands on
  servers reachable through your bastion session. Use `confirm` or `readonly` for production.
- Anyone with local user-level code execution can read `config.json` (it is mode `600`, same
  trust boundary as your SSH keys).
- The extension can only act on terminals the logged-in user has already opened; it cannot
  escalate bastion permissions.

## Reporting a vulnerability

Open a private security advisory via GitHub ("Report a vulnerability" on the Security tab) or
contact the maintainers directly. Please do not open public issues for exploitable findings.
