# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.0-no-remote-ai] - 2026-12-26

### 新增

- 扩展设置页新增「Agent 模式」下拉：`approval`（审批模式，默认）与 `manual`（手工模式）。daemon 按扩展上报的模式硬拦截越模式工具调用并写入审计；MCP 会话按连接时的模式注册工具与 `instructions`，新增只读工具 `get_config` 可查询当前模式与允许的工具列表。
- 手工模式新增 `suggest_command`：Agent 一次给出一条建议命令，在终端页浮卡展示命令与中文说明，由人手工敲入执行后点「已执行完，读取结果」返回该时段输出；全程不写终端、不加哨兵、免审批且不要求侧边栏打开，命中红线的建议直接拒绝、不弹卡片。
- mock 新增 `strictUp` / `handshake` / `singleFrame` / `splitChar` / `closeAfter` 开关与 5 个自检用例，用于复现 `anheng-mingyu` 已知扩展侧协议问题。

### 变更

- 移除 daemon 内置 Agent 循环、聊天管理与远程 AI 服务商配置（`agentLoop` / `chatManager` / `providers` / `chat_*` 协议），对话全部发生在外部 MCP 客户端；侧边栏移除聊天输入与审批历史，改为模式横幅、共享上下文与审批模式下的审批卡片。

## [0.4.6-no-remote-ai] - 2026-12-24

### 新增

- 命令功能说明提供两套并行方案：默认沿用本地确定性解析；扩展设置「04 审批与审计」新增「使用 LLM 提供的命令说明」开关（默认关闭），开启后审批卡片与系统通知优先展示调用方 LLM 随工具调用附带的 `purpose` 一句话说明，未提供或内容无效时自动回退到本地说明。
- 写类工具（`send_command`、`send_key`、`upload_file`、`download_file`）增加可选 `purpose` 参数，供 MCP 客户端的 LLM 填写命令用途；说明仅作展示，不改变审批与审计规则。

## [0.4.5-no-remote-ai] - 2026-12-24

### 新增

- 审批卡片与系统通知展示命令功能说明（如「执行脚本与命令」「查看文件内容」等），便于确认命令用途。
- 扩展设置新增「自动配对」：填写本地 daemon 地址后可直接从 `/pair` 获取令牌，无需手动复制。
- 开启「模拟人工」后，AI（`mcp` / `agent`）发起的 `send_command` 单条命令最多允许 2 个连接符（`&&`、`||`、`;`、`|`、`&`、换行各算 1 个，引号内和转义字符不计）；超过上限直接拒绝并把原因返回 AI，不弹审批卡片、不执行。

### 变更

- `AGENTS.md` 终端操作规则补充「模拟人工」下的连接符限制。

## [0.4.4-no-remote-ai] - 2026-12-19

### 修复

- 将 Vite 依赖提升至 7.3.8，关闭 GHSA-p4f5-76q4-ffq7 / CVE-2026-140097（开发服务器远程代码执行）严重漏洞。
- 本次仅更新依赖，无功能变更。

## [0.4.3-no-remote-ai] - 2026-12-07

### 新增

- 模拟人工倒计时期间，侧边栏新增「跳过等待」按钮：点击后立即终止当前命令的输入等待并开始输入，无需等完整倒计时；队列中后续命令仍按各自设定照常等待。

## [0.4.2-no-remote-ai] - 2026-12-05

### 修复

- 将 `cross-spawn` 提升至 7.1.1、`minimatch` 提升至 11.0.10、`glob` 提升至 14.0.6，关闭发布后重新扫描发现的 Dependabot 告警。

## [0.4.1-no-remote-ai] - 2026-12-05

### 修复

- 消除 CodeQL 告警：终端输出截断、命令分词与引号处理改为线性扫描，MCP HTTP 的 Bearer 令牌解析改用字符串处理，移除 mock 中的无效替换；新增对抗性输入回归测试。
- 升级 `ws` 至 8.23.1、`cross-spawn` 至 7.1.0，关闭 Dependabot 报告的高危与严重漏洞。

## [0.4.0-no-remote-ai] - 2026-12-02

### 新增

- 扩展设置新增“模拟人工”：可设置每条 `send_command` 输入前的固定等待，默认 30 秒
  （可调范围 5 秒 – 24 小时，关闭或填 0 即停用）。设置变更即时生效，无需重建会话。
- 等待期间侧边栏与终端页面同步显示倒计时；终端页浮层只存在于本地 DOM，
  不会进入 PTY 数据流或堡垒机录像。
- 命令按批准顺序进入 FIFO 队列逐条消费：每条命令轮到自己时才开始倒计时，
  避免多条已批准命令同时敲入终端；排队的命令会显示前方还有几条。

### 变更

- `send_key`、只读工具不受模拟人工影响；文件传输的内部命令携带 `internal:true`，
  跳过等待但仍占用队列，避免批次之间插入人工命令。
- `pnpm lint` 现在同时检查 `mocks/`，修复了该目录下 10 处未使用变量/表达式问题。
- 补齐全仓库 prettier 格式化（mock 页面、若干源码与静态页），纯样式调整。

## [0.3.0-no-remote-ai] - 2026-11-26

### 新增

- 新增 `bastion-pilot mcp-http`：在 `127.0.0.1` 上以 Streamable HTTP 传输暴露同一套 MCP 工具，
  供无法拉起本地 stdio 子进程、只能填写服务地址的客户端使用（例如豆包工作）。默认端口
  `8766`，可用 `--port` 或配置项 `server.mcpHttpPort` 覆盖。
  - 请求需携带配对令牌：`Authorization: Bearer <security.token>`，令牌取自
    `~/.bastion-pilot/config.json`；缺失或不匹配直接返回 401。
  - 按连接维持状态化会话，每个会话独立绑定一个 server 实例；与 stdio 入口共用同一个
    daemon、同一套工具、审批策略与审计链路。
  - 只监听回环地址，不对外网暴露。

### 变更

- `mcpServer.ts` 拆出可复用的 `connectHub` / `createMcpServer`，stdio 入口行为保持不变，
  Claude Code / Codex 现有配置无需调整。
- 仓库统一执行 prettier 格式化，覆盖 Markdown 表格对齐、代码表达式换行与 mock 页面、
  扩展静态页的标签与样式规范化；新增 `.prettierignore` 忽略构建产物与 `pnpm-lock.yaml`。
  本次格式化为纯样式调整，不改变任何行为。

## [0.2.3-no-remote-ai] - 2026-11-26

### 变更

- 侧边栏不再回放共享上下文历史：关闭侧边栏即清空消息列表，重新打开从空白开始，只显示打开期间
  本地 Agent 的实时消息。共享上下文仍完整保存在 `~/.bastion-pilot/shared-context.json`，
  MCP 侧 `get_shared_context` / `append_shared_context` 不受影响。

### 移除

- 面板协议移除 `get-shared-context`（面板端口）请求：扩展不再向 daemon 索取
  `shared_context_replay` 回放。

- 移除侧边栏「审批历史 · 当前终端」：daemon 不再记录与回放审批历史，协议删除
  `approval_history` 消息。审批决策仍写入本地审计日志（`~/.bastion-pilot/audit/`），
  终端操作在堡垒机侧同样有完整录像。

## [0.2.2-no-remote-ai] - 2026-11-15

无远程 AI 服务商系列的首个版本，基于上游 0.2.2 重建。扩展内没有 AI 服务商配置、API Key
或侧边栏聊天输入；对话请使用 Codex / Claude Code 等 MCP 客户端，侧边栏只负责审批与只读共享上下文。

### 新增

- 支持 Mingyu V2.0 堡垒机（`anheng-mingyu` profile，含 GB18030 载荷识别）。
- 隐藏哨兵（扩展设置中的“命令完成标记不脏屏”）：隐藏哨兵自身回显并通过 APC 回传退出码，
  保持终端画面干净；默认关闭，可见 `echo` 哨兵仍为后备。
- 侧边栏底部「审批历史 · 当前终端」：显示已批准 / 已拒绝 / 已超时的审批请求，历史由本地 daemon 维护。
- `mocks/`：覆盖 6 个内置 profile 的本地模拟堡垒机页面，以及协议自检脚本 `mocks/selftest.mjs`。
- `AGENTS.md`：面向 AI Agent 的 MCP 配置与操作指南。

### 变更

- 移除远程 AI 服务商：扩展不再包含 provider 配置、API Key 聊天模式与侧边栏聊天输入。
- 产品名统一用字母表示（`mingyu` / `anheng-mingyu`），不出现中文产品字样。

### 修复

- 升级 `hono`、`zod`、`vitest`、`minimatch` 等依赖以消除 Dependabot 告警；工具 schema 改用
  Zod 4 的 `z.toJSONSchema()` 生成。
- 处理 CodeQL 代码扫描告警：会话 ID 改用 `crypto.getRandomValues()`，移除多项式正则，
  CI 声明只读 `GITHUB_TOKEN` 权限。

## [0.2.2] - 2026-10-29

### Fixed

- The built-in side-panel chat never sent its system prompt to the provider — the safety-first
  operator rules were defined but silently dropped from every request.

### Added

- Provider retry with exponential backoff for transient failures (429 / 5xx / network errors),
  bounded by `agent.maxRetries` (default 2) and skipped once anything has been streamed, so a
  mid-stream failure never duplicates output.
- Request-context trimming: tool results older than the last 6 are truncated to
  `agent.contextToolChars` (default 2000) so long sessions do not blow up the context window;
  session transcripts keep the full text.
- Side-panel chat history now survives restarts: the daemon resumes the latest persisted chat
  and replays it to the panel (`chat_replay`).
- The MCP server process (HubClient) reconnects to the daemon indefinitely with capped
  exponential backoff instead of giving up after eight attempts.
- Side panel shows a diagnostic hint when the daemon is connected but no terminal is hooked
  ("reload the terminal tab after granting site access").

## [0.2.1] - 2026-10-29

### Fixed

- `list_sessions` now reports every hooked terminal: the service worker answers from its global
  session registry instead of relaying to a single content controller (multi-tab / multi-iframe
  discovery was broken).
- Binary WebSocket streams are only accepted as terminals when they look like PTY output
  (printable-text ratio heuristic); analytics/protobuf sockets no longer get hooked.
- File transfers abort instead of corrupting data when the terminal is busy: the exists probe,
  temp-file init and every upload batch now verify completion and exit codes.
- In-flight tool calls fail immediately when the browser disconnects, instead of hanging until
  the timeout (pending calls are now keyed by connection).
- `/health` no longer exposes session URLs (bastion tokens can leak via query strings); it
  reports a `sessionCount` instead.
- `wait_output` without an explicit cursor waits from the current end of output rather than
  replaying the whole scrollback.
- `upload_file`/`download_file` results render as human-readable text.

### Added

- Bracketed-paste command typing with a one-shot per-session probe: supported shells (bash/zsh
  with readline) receive commands wrapped in paste markers, so tabs and multi-line payloads can
  no longer be mangled by readline; unsupported shells automatically fall back to plain typing.

### Changed

- npm distribution instructions use `pnpm publish` (the manifest carries a pnpm workspace range).

## [0.2.0] - 2026-10-29

### Added

- `upload_file` / `download_file` tools: file transfer through the terminal via base64 chunks
  (heredoc batching on upload, cursor-chained capture and pure-base64 extraction on download),
  64 MB per-file cap, overwrite protection, downloads stored with mode 600.
- Per-session terminal transcripts: every tool result is appended to
  `~/.bastion-pilot/transcripts/<sessionId>.log` for post-incident replay; disable with
  `transcripts.enabled: false`; inspect with the new `bastion-pilot transcripts [id] [--tail N]`
  command.
- iframe-based terminals: content scripts now inject into all frames, so terminals embedded in
  an iframe (e.g. JumpServer luna layouts) hook as their own session, marked `· frame` in the
  side panel.
- Experimental site profiles: Teleport, Qizhi (齐治), Aliyun Bastionhost (raw xterm.js framing,
  product-specific DOM hints).
- npm publish readiness for the bridge package (`bastion-pilot`): bin, files, repository,
  engines, publishConfig and `prepublishOnly`; the bundle is fully self-contained so
  `npx bastion-pilot mcp` works once published.

### Changed

- Config gains the `transcripts.enabled` switch (default on).
- Versions bumped to 0.2.0 across the monorepo and the extension manifest.

## [0.1.0] - 2026-10-29

Initial release.

### Added

- Wire protocol v1 between the daemon and its clients (browser extension, MCP server process,
  side-panel chat) with token authentication.
- Agent tool contract: `list_sessions`, `send_command`, `read_output`, `wait_output`, `send_key`,
  `get_screen`.
- Local daemon: localhost-only WS hub, approval policy (`auto`/`confirm`/`readonly` + allowlist),
  JSONL audit log, oversized-output persistence, `/health` endpoint, CLI (`daemon`, `mcp`,
  `init`, `doctor`).
- MCP stdio server for Claude Code / Codex with automatic daemon spawn.
- Built-in agent loop for OpenAI-compatible providers with SSE streaming and tool-call
  accumulation.
- MV3 browser extension: MAIN-world WebSocket interception, cursor-addressed output buffer with
  ANSI rendering, completion sentinel with exit-code extraction, side-panel chat, options page
  with opt-in site grants, approval notifications.
- Declarative site profiles (generic-xterm, JumpServer/koko) with raw/JSON/base64 framers.
- CI (lint, typecheck, 86 tests, build, extension zip artifact, tagged releases).

[0.1.0]: https://github.com/yueseqaz/bastion-pilot/releases/tag/v0.1.0
