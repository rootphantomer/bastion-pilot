# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0-no-remote-ai] - 2026-12-26

### 创始版本发布

这是 BastionPilot 的首个公开版本，把 Claude Code、Codex 等外部 MCP 客户端接入浏览器中的堡垒机 Web 终端，由本地 bridge 统一处理会话、审批与审计。

**包含组件**

- MV3 浏览器扩展：MAIN world WebSocket 拦截与终端输出 tee、按 profile 适配的帧解析、侧栏审批与共享上下文、站点授权与模式设置。
- 本地 bridge：daemon（WS hub、写操作审批、JSONL 审计、超长输出与转录落地）、MCP stdio server、命令行工具（`init` / `daemon` / `doctor` / `mcp`）。
- wire 协议包：客户端与 daemon 之间的消息定义、工具 schema 与终端文本渲染。

**工具集**

- 只读：`list_sessions`、`read_output`、`wait_output`、`get_screen`、`get_shared_context`、`get_config`。
- 终端写入（默认需人工批准）：`send_command`、`send_key`、`upload_file`、`download_file`。
- 手工模式与共享上下文：`suggest_command`（仅生成建议卡片，由人手工敲入执行）、`append_shared_context`。

**快速开始**

```bash
pnpm install --frozen-lockfile && pnpm build
node packages/bridge/dist/cli.js init
node packages/bridge/dist/cli.js daemon
node packages/bridge/dist/cli.js mcp
```

加载 `packages/extension/dist`，在 Options 中填写 `ws://127.0.0.1:8765` 与配对令牌，授予堡垒机站点并选定 profile；终端页需在授权之后打开或刷新。完整步骤见 `README.zh-CN.md`。

**已知限制**

- 一个标签页当前只 hook 一个会话；`anheng-mingyu` profile 另有 5 项扩展侧协议已知问题，详见 `docs/anheng-mingyu-findings.md`。
- 服务器操作遵守 `docs/ops-redlines.md`，遇到口令或登录提示需由人手工输入。
