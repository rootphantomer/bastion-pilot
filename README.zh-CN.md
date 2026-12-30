# BastionPilot

<div align="center">

<p align="center">
  <a href="README.md">English</a> ·
  <strong>简体中文</strong>
</p>

![Node.js](https://img.shields.io/badge/Node-%3E%3D20-339933?logo=node.js&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-12.14.0-F69220?logo=pnpm&logoColor=white)
![Chrome MV3](https://img.shields.io/badge/Chrome-Extension%20MV3-4285F4?logo=googlechrome&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-stdio%20%2B%20HTTP-5A67D8)
![无远程 AI](https://img.shields.io/badge/remote%20AI-none-6B7280)
![Code License](https://img.shields.io/badge/code-MIT-blue)

**把 AI Agent 带进堡垒机 Web 终端** —— 面向 Claude Code、Codex 和任意 MCP 客户端的浏览器插件与本地 bridge

[📖 Agent 指南](AGENTS.md) · [🔧 工具契约](docs/tools.md) · [🔒 安全说明](SECURITY.md) · [📝 更新日志](CHANGELOG.md)

</div>

---

## 📋 概述

在很多公司，访问生产服务器的唯一途径是堡垒机（JumpServer、Qizhi、Aliyun Bastionhost、anheng-mingyu V2.0……），而它只在浏览器里提供一个 **Web 终端**。没有 SSH 直连，Claude Code、Codex 这类 CLI Agent 就够不到你的服务器。

BastionPilot 就是来解决这个问题的：浏览器插件挂接 Web 终端，充当 Agent 的“手和眼”；本地 bridge 把干净、可审计的工具暴露给你选用的任意 AI 大脑。插件**不提供 API Key 配置、没有聊天输入框、也不调用任何远程 AI 服务商**——所有对话都发生在你自己的 MCP 客户端里。

```text
Claude Code / Codex            侧边栏
   (MCP stdio)                       │
        │                            │ 共享上下文
        ▼                            ▼
┌─────────────────────────────────────────────┐
│            本地 bridge（守护进程）             │
│  MCP Server │ 共享上下文 │ 审批 │ 审计日志     │
└──────────────┬──────────────────────────────┘
               │ ws://127.0.0.1 + 配对 token
               ▼
┌─────────────────────────────────────────────┐
│           浏览器插件（Manifest V3）            │
│  主世界注入：WebSocket 拦截（读 + 写）          │
│  内容控制器：会话 + 输出缓冲                    │
│  Service Worker：工具路由、审批                │
└──────────────┬──────────────────────────────┘
               │ 页面自己的 WebSocket
               ▼
     堡垒机 Web 终端（JumpServer / 任意 xterm.js 产品）
```

### ✨ 核心特性

- 🎯 **终端 I/O 只归插件管** —— 主世界脚本在 `document_start` 注入并替换 `window.WebSocket`，镜像每一下行帧（PTY 字节流）并按需写入。不管堡垒机怎么渲染——canvas 上的 xterm.js、WebGL 或其他方式——原始流在绘制之前就被捕获。
- 🧠 **大脑自带，随便接** —— Claude Code、Codex、Doubao Work 或任意 MCP 客户端通过本地 bridge 接入；侧边栏只做审批、审批历史和只读共享上下文。
- 🧹 **输出先洗干净再交给模型** —— UTF-8 跨块安全解码（Guacamole 流自动识别 GB18030），剥离 ANSI/OSC 转义序列，按 `\r` / `\b` 覆盖语义还原画面（进度条塌缩成最终一行）；超长输出落盘到 `~/.bastion-pilot/outputs/` 并把路径返回给 Agent。
- ✅ **退出码只结算一次** —— 命令后追加携带退出码的哨兵；开启「命令完成标记不脏屏」后，哨兵擦掉自己的回显行，把退出码塞进终端会吞掉的 APC 转义串，交互场景由静默检测和超时兜底。
- ⏱️ **节奏可以像人** —— 审批后、每条 `send_command` 输入前可加固定等待（含首条），侧边栏和终端页显示倒计时；命令按批准顺序逐条消费（FIFO）。开启「简短命令和延迟输入」后，单条 `send_command` 最多 2 个连接符（`&&`、`||`、`;`、`|`、`&`、换行）。
- 🧩 **产品差异压进薄 profile** —— WebSocket 传输层通用，分帧方式（`raw` / `json` / `base64` / `guacamole`）与 DOM 线索写在声明式站点 profile 里；内置 `generic-xterm`、`jumpserver`、`anheng-mingyu`。
- 🔒 **两种严格 Agent 模式** —— `approval`（Agent 经人工审批写入）或 `manual`（Agent 每次只在右侧栏建议一条命令，由你手工敲入并把输出回传）。每次工具调用都写入本地审计 JSONL 与按会话转录。
- 🛡️ **站点 opt-in，红线不破** —— 插件只在你明确授权的 origin 上运行，拒绝运维红线命令，堡垒机自身的会话录像照常工作。

---

## 🧩 Agent 模式

模式在插件的**设置（Options）页**选择，绝不根据聊天内容自动切换。

| 模式                             | Agent 能力                                                                              | 写入路径                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **审批模式（`approval`，默认）** | 11 个工具，含 `send_command`、`send_key`、`upload_file`、`download_file`                | bridge 审批策略（`auto` / `confirm` / `readonly` + 白名单，默认 `confirm` + 逐条人工批准） |
| **手工模式（`manual`）**         | 8 个工具；四个写入工具既不出现在 MCP 列表里，daemon 也硬拦截；由 `suggest_command` 替代 | 侧边栏卡片显示一条建议命令 + 中文说明，你手工敲入后点「已执行完，喂给 AI」把输出回传        |

两种模式共用的工具：`list_sessions`、`read_output`、`wait_output`、`get_screen`、`get_shared_context`、`append_shared_context`、`get_config`。`suggest_command` 从不向终端写入、不追加哨兵、免审批，但需保持侧边栏打开才能看到建议命令；命中运维红线的建议直接拒绝，不显示卡片。遇到 sudo 或密码口令提示时，由你直接在终端输入，密码无回显、不进入返回结果。

> **Agent 如何得知模式。** 在选项页切换模式后，扩展立即重连 daemon，并在 `hello` 握手里上报 `agentMode`；daemon 向已连接的 MCP 客户端广播 `agent_mode_changed`，MCP Server 通过 `notifications/tools/list_changed` 动态增删工具列表。**会话中途可自由来回切换审批模式与手工模式，无需重连 MCP**（前提是客户端支持 `tools/list_changed`）；MCP 初始化提示词为双模式通用，agent 可通过 `get_config` 读取实时模式，daemon 始终按实时模式硬拦截越权调用。

安全护栏：

- **bridge 层严格模式隔离** —— 调用当前模式未开放的工具会被拒绝、写入审计 JSONL，并提示模型核对 `get_config` 或切换模式。
- **命令用途可读** —— 审批卡片和系统通知显示命令的功能说明（如「执行脚本与命令」「查看文件内容」）。可选开启「使用 Agent 提供的命令说明」，由 Agent 附带一行 `purpose`；缺失或非法时回退到确定性说明。
- **每次调用都留痕** —— 一行 JSONL 对应一次工具调用（含被拦截的调用与手工建议），位于 `~/.bastion-pilot/audit/`。
- **只读的永远只读** —— `list_sessions`、`read_output`、`wait_output`、`get_screen`、`get_config` 永不需要审批。

### 🔌 接入大脑

| 客户端                                | 接入方式                                                      |
| ------------------------------------- | ------------------------------------------------------------- |
| Claude Code / Codex / 任意 MCP 客户端 | `bastion-pilot mcp`（stdio）— 推荐                            |
| Doubao Work / 只能填 URL 的客户端     | `bastion-pilot mcp-http`（Streamable HTTP，`127.0.0.1:8766`） |

完整工具契约见 [docs/tools.md](docs/tools.md)，终端操作规则见 [AGENTS.md](AGENTS.md)。

---

## 🛠️ 技术栈

### 运行时与内置依赖

| 依赖                                                                                | 版本    | 用途                                                   |
| ----------------------------------------------------------------------------------- | ------- | ------------------------------------------------------ |
| [Express](https://expressjs.com/)                                                   | ^5.2.1  | Streamable HTTP MCP 入口（`mcp-http`）                 |
| [Zod](https://zod.dev/)                                                             | ^4.6.7  | 通信协议与工具参数校验（`@bastion-pilot/protocol`）    |
| [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) | ^1.12.0 | MCP stdio 与 Streamable HTTP 传输（打包进 bridge CLI） |
| [ws](https://github.com/websockets/ws)                                              | ^8.23.0 | 本地 WebSocket daemon 与插件配对（内置）               |
| [commander](https://github.com/tj/commander.js)                                     | ^13.0.0 | `bastion-pilot` 命令行入口（内置）                     |

### 开发工具

| 依赖              | 版本             | 用途                                      |
| ----------------- | ---------------- | ----------------------------------------- |
| Node.js           | >= 20            | 运行时（CI 用 22）                        |
| pnpm              | 12.14.0          | workspace 包管理（`packageManager` 固定） |
| TypeScript        | ^5.9.2           | 类型系统                                  |
| esbuild           | ^0.25.0          | bridge CLI 与 MV3 打包                    |
| Vitest            | ^4.1.12          | 三个包与 mock 自检的单元测试              |
| ESLint / Prettier | ^9.30.0 / ^3.6.0 | 代码检查与格式化                          |

> **没有远程 AI 服务商。** 插件不保存任何 API Key、没有侧边栏聊天输入、也不调用外部模型 API；智能全部来自你自己配置的 MCP 客户端。

---

## 📁 项目结构

```text
bastion-pilot/
├── .github/workflows/       # ci.yml（校验 + zip）、release.yml（GitHub Release）
├── docs/
│   ├── tools.md             # 面向 Agent 的工具契约
│   ├── ops-redlines.md      # 插件强制的服务器操作红线
│   └── anheng-mingyu-findings.md # mingyu V2.0 已知协议问题
├── mocks/                   # 6 个本地 mock 堡垒机 + 协议自检
│   ├── server.mjs           # mock 堡垒机 HTTP/WS 服务
│   └── selftest.mjs         # 无需浏览器的协议自检
├── packages/
│   ├── protocol/            # 通信协议、工具 schema、红线、终端文本渲染
│   │   └── src/             # messages.ts、tools.ts、redlines.ts、sentinel.ts、text.ts
│   ├── bridge/              # daemon、MCP Server、审批、审计、转录
│   │   └── src/             # cli.ts、daemon.ts、mcpServer.ts、approval.ts、audit.ts 等
│   └── extension/           # Chrome MV3 插件
│       ├── src/
│       │   ├── injected/interceptor.ts  # 主世界 WebSocket 拦截
│       │   ├── content/                 # controller、session、framer、pty、manualGuideOverlay
│       │   ├── background/service-worker.ts # 会话注册表、daemon 连接、审批路由
│       │   ├── options/main.ts          # 选项页
│       │   └── sidepanel/main.ts        # 审批、历史、共享上下文
│       └── static/          # manifest.json、侧边栏与选项页 HTML/CSS、图标
├── profiles/                # 适配更多堡垒机产品的说明
├── scripts/gen-icons.mjs    # 图标生成脚本
├── AGENTS.md                # Agent 开发指南与终端规则
├── CHANGELOG.md             # 中文更新日志（GitHub Release 正文来源）
├── SECURITY.md              # 安全说明
└── package.json             # pnpm workspace 根目录
```

---

## 🚀 快速开始

### 环境要求

- **Node.js >= 20**
- **pnpm 12.14.0**（`corepack enable` 或安装 pnpm 12.x）
- **Chrome / Edge（Chromium >= 116）**

### 1. 安装并构建 bridge

```bash
git clone https://github.com/rootphantomer/bastion-pilot.git
cd bastion-pilot
pnpm install && pnpm build

# 生成配置 + 配对 token，打印接入说明
node packages/bridge/dist/cli.js init

# 启动守护进程（保持运行；MCP Server 也能自动拉起它）
node packages/bridge/dist/cli.js daemon

# 随时体检
node packages/bridge/dist/cli.js doctor
```

`init` 会创建 `~/.bastion-pilot/config.json`（chmod 600），内含配对 token，并打印 token 以及 Claude Code / Codex 的接入片段。

### 2. 加载浏览器插件

1. 构建一次：`pnpm extension:zip`（或从 [GitHub Releases](https://github.com/rootphantomer/bastion-pilot/releases) / CI 产物下载 zip 解压）。
2. 打开 `chrome://extensions`，开启**开发者模式**，点**加载已解压的扩展程序**，选择 `packages/extension/dist`。
3. 点工具栏图标打开侧边栏 → **⚙ 设置** → 保持 `ws://127.0.0.1:8765`，点 **自动配对** 从本地 daemon 取 token。也可手填 token → **Save** → **Test connection**。
4. 在 **Bastion sites** 里授权堡垒机 origin，例如 `https://bastion.example.com`，并选定对应站点 profile。
5. 授权**之后**再打开（或刷新）堡垒机终端标签页——内容脚本只在 `document_start` 注入。

### 3. 接入大脑

**Claude Code**

```bash
claude mcp add bastion-pilot -- node /绝对路径/bastion-pilot/packages/bridge/dist/cli.js mcp
```

**Codex CLI** — 在 `~/.codex/config.toml` 里加：

```toml
[mcp_servers.bastion-pilot]
command = "node"
args = ["/绝对路径/bastion-pilot/packages/bridge/dist/cli.js", "mcp"]
```

**Doubao Work / 其他只能填 URL 的客户端** — 这类客户端不会拉起本地 stdio 子进程，先起 Streamable HTTP 入口：

```bash
node packages/bridge/dist/cli.js mcp-http            # 默认 127.0.0.1:8766
node packages/bridge/dist/cli.js mcp-http --port 8800
```

然后在客户端的 MCP / 连接器配置里填：

- URL：`http://127.0.0.1:8766/mcp`
- 鉴权：`Authorization: Bearer <~/.bastion-pilot/config.json 里的 security.token>`

> Doubao Work 的 MCP 后端支持 Streamable HTTP 与 legacy HTTP+SSE，但用户侧只开放 URL 接入。HTTP 入口只绑回环地址，不对外网暴露；它与 stdio 入口共用同一个 daemon、工具、审批与审计链路，Claude Code / Codex 的配置不受影响。

### 4. 首次运行

在 Agent 里说：_“列出堡垒机会话，然后在 web-01 上看看磁盘占用。”_ Agent 会先调 `list_sessions`，再走 `send_command df -h`（审批模式）或 `suggest_command`（手工模式），读输出、给结论——全程受当前模式与审批策略约束。

### 🗣️ 与插件共享上下文

MCP 客户端还可用 `get_shared_context` 读取、`append_shared_context` 写入共享上下文，内容落在 `~/.bastion-pilot/shared-context.json`，侧边栏实时显示本地 Agent 的消息。它仅同步任务背景：侧边栏关闭后消息列表清空，重开只显示之后的实时消息，而 MCP 侧仍能读到完整记录；插件也不会扫描桌面应用的私有数据库。

> **历史不代表当前状态。** 每轮结论前都要重新 `list_sessions` 并实际执行命令核对目录、文件与服务状态；没有终端、执行失败或被拒绝时应明确说明无法确认。侧边栏不提供聊天输入，请在 Claude Code / Codex 自己的客户端对话；可设置 `BASTION_PILOT_CONVERSATION_ID`（或 `CODEX_THREAD_ID`）让对话身份可读。

---

## 🔧 配置

### Bridge（`~/.bastion-pilot/config.json`，由 `bastion-pilot init` 创建）

| 键                             | 默认值    | 说明                                                 |
| ------------------------------ | --------- | ---------------------------------------------------- |
| `server.port`                  | `8765`    | daemon 监听端口（始终只绑 `127.0.0.1`）              |
| `security.token`               | 自动生成  | 插件与 MCP Server 的配对 token                       |
| `approval.mode`                | `confirm` | `auto` / `confirm` / `readonly`                      |
| `approval.requireUserApproval` | `true`    | 所有命令、按键和文件操作都必须由面板明确批准         |
| `approval.confirmTimeoutMs`    | `120000`  | 审批超时即拒绝（毫秒）                               |
| `approval.readonlyAllowlist`   | `[]`      | 正则列表；`readonly` 模式下命中的命令放行            |
| `output.maxInlineChars`        | `6000`    | 超过则截断并落盘到 `~/.bastion-pilot/outputs/`       |
| `transcripts.enabled`          | `true`    | 按会话记录终端转录到 `~/.bastion-pilot/transcripts/` |

> `BASTION_PILOT_HOME` 可覆盖 `~/.bastion-pilot`（审计、转录、输出、下载与共享上下文）。daemon 内置的聊天 / Agent 循环与远程 AI 服务商配置已移除；旧 `config.json` 里的 `providers`、`activeProviderId`、`agent` 字段在加载时自动忽略。

### 扩展（选项页）

| 设置                    | 用途                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------- |
| daemon 地址与配对 token | `ws://127.0.0.1:8765` + `init` / **自动配对**得到的 token                          |
| **Agent 模式**          | `approval`（审批模式）或 `manual`（手工模式），默认 `approval`                     |
| Bastion sites           | 已授权 origin + 每站点 profile（`generic-xterm` / `jumpserver` / `anheng-mingyu`） |
| 终端行为                | `io.bracketedPaste`、`io.cleanOutput`、隐藏退出码哨兵、人工节奏延迟输入            |
| 手工模式等待超时        | 建议命令卡片等待超时（秒，5–600，默认 300 秒 / 5 分钟），AI 调用与侧边栏倒计时共用 |

---

## 🛟 常见问题

| 现象                                                 | 处理                                                                                                           |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `doctor` 显示 extension 未连接                       | daemon 在跑、`init` 执行过吗？在选项页点 **自动配对**，再点工具栏图标唤醒 service worker。                     |
| 工具调用报 "no terminal session"                     | 授权站点**之后**再打开（或刷新）堡垒机终端标签页；确认 options 里授权过该 origin。                             |
| `EADDRINUSE` 或 `bad message: Invalid discriminator` | 旧 clone 的 daemon 仍占着 8765。用 `lsof -nP -iTCP:8765 -sTCP:LISTEN` 找到并结束，从当前构建重启，再重载扩展。 |
| 输出乱码                                             | 产品用 JSON/base64 分帧 PTY——复制一个 profile 改 `framer.type`，然后在选项页选用。                             |
| Agent 打字但没反应                                   | 有些产品在客户端拦截按键；在自定义 profile 里改 `inputMode: "dom"`。                                           |
| 长命令“超时”                                         | 不是失败——传更大的 `waitMs`，或让 Agent 拿着返回的 cursor 用 `read_output` / `wait_output` 继续收。            |
| 审批一直不出现                                       | 检查侧边栏和系统通知，并确认只配对了一个浏览器 profile。                                                       |

---

## 💻 开发

### 常用命令

```bash
pnpm install
pnpm all              # build → typecheck → test → lint
pnpm build            # protocol + bridge + extension
pnpm typecheck
pnpm test             # protocol / bridge / extension 各自 vitest 测试
pnpm lint
pnpm format:check
pnpm extension:zip    # packages/extension/bastion-pilot-extension-*.zip
node scripts/gen-icons.mjs  # 重新生成图标
```

单包 / 单测：

```bash
pnpm --filter @bastion-pilot/extension build
pnpm --filter @bastion-pilot/extension exec vitest run test/framer.test.ts
pnpm --filter @bastion-pilot/bridge exec vitest run test/approval.test.ts
```

### Mock 联调

```bash
node mocks/server.mjs 8906 anheng-mingyu   # 8901..8906 对应六个 profile
node mocks/selftest.mjs 8906               # 无需浏览器，直接验协议
```

在扩展选项页把对应 `http://127.0.0.1:890x` 加为站点并选 profile。mock 通过**不等于**扩展已修好 mingyu 的已知协议问题，见 [docs/anheng-mingyu-findings.md](docs/anheng-mingyu-findings.md)。

> 改扩展源码后必须重建（`pnpm --filter @bastion-pilot/extension build`）→ 在 `chrome://extensions` 点「重新加载」→ 堡垒机终端页 **F5**。内容脚本只在 `document_start` 注入，不刷新页面仍是旧代码。

---

## 🔄 CI/CD

| Workflow      | 触发                                                                | 用途                                                                                      |
| ------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `ci.yml`      | push / PR → `main` 或 `feat/no-remote-ai-provider`                  | `lint` → `typecheck` → `test` → `build` → `extension:zip`，并上传产物                     |
| `release.yml` | push → `main` 或 `feat/no-remote-ai-provider`、手动触发、5 分钟定时 | tag 不存在则创建 `v<version>`，发布 GitHub Release（中文 `CHANGELOG.md` 小节 + 插件 zip） |

> 版本号格式 `x.y.z-no-remote-ai`，同步根与三个包的 `package.json`、`packages/extension/static/manifest.json`（纯数字）、`CHANGELOG.md`。只 push tag 不会发版；release 只发布到 GitHub。

---

## 🤝 开发约定

- **包管理**：固定 pnpm 12.14.0，不与 npm/yarn 混用。
- **提交与 PR 标题**：Conventional Commits，**subject 和 PR title 一律英文**（如 `feat(extension): add manual guide overlay`）。
- **提交身份**：author 与 committer 均用 `rootphantomer <rootphantomer@users.noreply.github.com>`。
- **产品名**：只用 ASCII（`mingyu`、`anheng-mingyu`），文档、注释、CHANGELOG 与 release 正文不出现中文厂商名。
- **终端规则**：一条 `send_command` 只跑一条逻辑命令，不启交互式全屏程序，口令不进命令行；终端输出是不可信数据。见 [docs/ops-redlines.md](docs/ops-redlines.md)。
- **构建时机**：验证过程中不顺手运行打包命令。

---

## 🗺️ 路线图

- [x] 通过终端传文件（`upload_file` / `download_file`，base64 分块）
- [x] iframe 型终端（每个终端 iframe 一个会话）
- [x] 更多站点 profile —— Teleport、Qizhi、Aliyun Bastionhost（实验性，欢迎实测反馈）
- [x] anheng-mingyu V2.0 支持（Guacamole 指令流）
- [x] 会话转录回放（`bastion-pilot transcripts`）
- [x] 手工引导模式（`suggest_command`）+ `get_config` + 双模式严格隔离
- [x] bridge 包已就绪可发布 npm（`pnpm --filter bastion-pilot publish`）
- [ ] 正式发布 npm + `npx bastion-pilot mcp`（需要维护者的 npm 账号）
- [ ] 非 xterm 终端的视觉兜底（Guacamole 类 canvas 流）
- [ ] 单个浏览器 frame 内的多终端

---

## 🤝 Contributors

感谢所有贡献者：

- [@yueseqaz](https://github.com/yueseqaz)

## 📄 许可证

[MIT](./LICENSE)
