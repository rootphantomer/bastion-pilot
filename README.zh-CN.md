# BastionPilot

[![CI](https://github.com/rootphantomer/bastion-pilot/actions/workflows/ci.yml/badge.svg)](./.github/workflows/ci.yml)
[English](./README.md)

**把 AI Agent 带进堡垒机 Web 终端。**

> AI Agent 请先读 [AGENTS.md](./AGENTS.md)，里面有 MCP 配置和工具调用约定。

在很多公司，访问生产服务器的唯一途径是堡垒机（JumpServer、齐治、阿里云堡垒机、mingyu V2.0……），而它只在
浏览器里提供一个 **Web 终端**。没有 SSH 直连，Claude Code、Codex 这类 CLI Agent 就够不到你的
服务器。BastionPilot 就是来解决这个问题的：一个浏览器插件挂接 Web 终端，充当 Agent 的
“手和眼”；一个本地 bridge 把干净、可审计的工具暴露给你选用的任意 AI 大脑。

```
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

## 工作原理

**终端 I/O 只归插件管。** 一段主世界脚本在 `document_start` 注入，替换 `window.WebSocket`：
把每一帧下行数据（PTY 字节流）镜像出来，并可以按需向终端写入。不管堡垒机产品怎么渲染——canvas
上的 xterm.js、WebGL、随便什么——原始流在绘制之前就已被捕获。

**所有大脑都接到同一条线上。** Claude Code / Codex 等 MCP 客户端走 daemon 的 MCP Server。侧边栏
只负责审批卡片和只读的共享上下文，不提供聊天输入。插件本身不配置、也不调用任何远程 AI 服务商。
两条路径汇入同一套工具执行器、审批策略和审计日志。

**输出先洗干净再交给模型。** PTY 字节流被解码（UTF-8；Guacamole 流自动识别 GB18030，跨块安全），
ANSI/OSC 转义序列被剥离，`\r`/`\b` 的覆盖语义被正确应用（进度条塌缩成最终一行）；超长输出落盘
到本地文件并把路径返回给 Agent——Claude Code 可以用自己的文件工具精读全文。

**退出码只结算一次。** 输入命令后追加的哨兵会带回退出码。默认保留可见标记；在扩展设置中开启
“命令完成标记不脏屏”后，哨兵会擦掉自己的回显行，并把退出码塞进 APC 转义串（终端会吞掉、不显示），
让堡垒机画面看起来就像人手动敲了这条命令。交互场景由静默检测和超时兜底。扩展设置里的“简短命令和延迟输入”会在批准之后、输入之前为每条 `send_command`（含首条）增加固定等待，侧边栏和终端页面都会显示
倒计时；命令按批准顺序逐条消费（FIFO），`send_key`、只读工具和文件传输的内部命令不受影响。
开启“简短命令和延迟输入”后，MCP 客户端发起的单条 `send_command` 最多允许 2 个连接符
（`&&`、`||`、`;`、`|`、`&`、换行各算 1 个，引号内和转义字符不计），超过会直接拒绝并把原因返回 AI。

**产品差异被压进很薄的 profile。** WebSocket 传输层是通用的；分帧方式（raw / JSON / base64 /
Guacamole）和 DOM 线索放在声明式的站点 profile 里。JumpServer、mingyu V2.0 内置支持；任何
xterm.js 系的产品用通用 profile 即可。

## 你会得到什么

| 大脑                                  | 接入方式                                                |
| ------------------------------------- | ------------------------------------------------------- |
| Claude Code / Codex / 任何 MCP 客户端 | `bastion-pilot mcp`（stdio）— 推荐                      |
| 豆包工作等只能填 URL 的客户端         | `bastion-pilot mcp-http`（Streamable HTTP）             |
| 侧边栏                                | 审批卡片（含命令功能说明）+ 本地 Agent 的只读共享上下文 |

扩展设置页提供明确的 **Agent 模式** 选择（二选一，不会根据聊天内容自动切换）：

- **审批模式（`approval`，默认）** —— 以前的所有行为都归在这里。Agent 可调用
  `send_command`、`send_key`、`upload_file`、`download_file`，写入类工具走审批策略
  （`auto` / `confirm` / `readonly` + 白名单，默认 `confirm` + 逐条人工批准）。此模式不开放
  `suggest_command`。
- **手工模式（`manual`）** —— Agent 不碰任何终端写入工具（`send_command` 等四个写入工具既不
  出现在 MCP 工具列表里，daemon 也会硬拦截）。Agent 用 `suggest_command` 一次给一条建议命令：
  堡垒机终端页弹出建议命令卡片（含中文说明），由你手工敲入执行后点「已执行完，读取结果」，
  Agent 拿到这段输出再给下一条建议。扩展全程不向终端写入任何内容，因此**免审批、不要求打开
  侧边栏**；命中运维红线的建议会被直接拒绝，不会弹出卡片。遇到 sudo 或需要输入密码口令时，
  由你直接在终端输入，密码无回显、不会进入返回结果。

两种模式都可用的工具：`list_sessions`、`read_output`、`wait_output`、`get_screen`、
`get_shared_context`、`append_shared_context`，以及读取当前模式的 `get_config`。审批模式共
11 个工具，手工模式共 8 个工具 —— 完整契约见 [docs/tools.md](./docs/tools.md)。

Agent 连上 MCP 时如何知道模式：在扩展选项页切换模式后，扩展会立即重连 daemon 并在 `hello`
握手里上报当前模式。MCP 客户端连上时（`bastion-pilot mcp` stdio，或 `mcp-http` 每个新建 HTTP
会话），MCP Server 从 daemon 读取当前模式，再据此生成该会话的 **工具列表** 和 **MCP 初始化提示词
（instructions）**，Agent 一上来就知道该走审批写入还是手工引导。**会话中途改模式需要重连 MCP
会话**（或新开一个 MCP 连接）：旧会话保留连接时的工具列表和提示词，同时 daemon 会按扩展实时上报
的最新模式拦截越权工具；拿不准时可调 `get_config` 核对。

安全机制：

- **审批在 bridge 层统一生效（仅审批模式的写入工具）。** `auto` / `confirm` / `readonly` + 白名单三档，在 bridge 层强制生效。默认 `confirm`：每条会改状态的命令都等你在侧边栏或系统通知里点一下。审批卡片和系统通知会显示命令的功能说明（如“执行脚本与命令”“查看文件内容”），便于确认命令用途。
- **每次调用都留痕。** 一行 JSONL 对应一次工具调用，写在 `~/.bastion-pilot/audit/`。
- **只读的永远只读。** `list_sessions`、`read_output`、`wait_output`、`get_screen` 永远不需要审
  批。`suggest_command` 也从不向终端写入（由你自己敲），同样免审批，但命中红线的建议会被拒
  绝展示。
- **站点访问完全 opt-in。** 插件只在你明确授权的 origin 上运行。
- **合规轨迹不变。** 堡垒机自己的会话录像照常工作——审批模式下 BastionPilot 像人一样打字，手工模式则完全由你本人敲入。

## 快速开始

### 1. Bridge（本地守护进程 + MCP Server）

需要 Node.js ≥ 20。

```bash
git clone https://github.com/yueseqaz/bastion-pilot.git
cd bastion-pilot
pnpm install && pnpm build

# 生成配置 + 配对 token，打印接入说明
node packages/bridge/dist/cli.js init

# 启动守护进程（保持运行；MCP Server 也能自动拉起它）
node packages/bridge/dist/cli.js daemon

# 随时体检
node packages/bridge/dist/cli.js doctor
```

`init` 会创建 `~/.bastion-pilot/config.json`（chmod 600），内含配对 token，并打印 token 以及
Claude Code / Codex 的接入片段。

### 2. 浏览器插件

Chrome / Edge（Chromium ≥ 116）：

1. 构建一次：`pnpm --filter @bastion-pilot/extension build`（或从 GitHub Releases / CI 产物下
   载 zip 解压）。
2. 打开 `chrome://extensions`，开启**开发者模式**，点**加载已解压的扩展程序**，选择
   `packages/extension/dist`。
3. 点工具栏图标打开 BastionPilot 侧边栏 → **⚙ 设置** → 保持 daemon URL
   （`ws://127.0.0.1:8765`），点 **自动配对**；插件会从本地 daemon 取 token，无需手填。
   也可以手动填 token → **Save** → **Test connection**。
4. 在 **Bastion sites** 里授权你的堡垒机 origin，例如 `https://bastion.example.com`。

### 3. 接上大脑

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

**豆包工作 / 其他只能填 URL 的客户端** — 这类客户端不会拉起本地 stdio 子进程，只能连接一个 MCP 服务地址，因此要先起 Streamable HTTP 入口：

```bash
node packages/bridge/dist/cli.js mcp-http            # 默认 127.0.0.1:8766
node packages/bridge/dist/cli.js mcp-http --port 8800
```

然后在该客户端的 MCP / 连接器配置里填：

- URL：`http://127.0.0.1:8766/mcp`
- 鉴权：`Authorization: Bearer <~/.bastion-pilot/config.json 里的 security.token>`

豆包工作的 MCP 后端支持 Streamable HTTP 与 legacy HTTP+SSE 两种远程传输，但用户侧只开放 URL 接入、不开放本地命令，所以走这条路径。它和 stdio 入口共用同一个 daemon、同一套工具、审批与审计链路：起好 `mcp-http` 后，在豆包工作的连接器里加一次，就能在这个客户端里直接让 Agent 操作堡垒机终端。

HTTP 入口只绑回环地址，不对外网暴露；stdio 入口完全不受影响，Claude Code / Codex 继续按上面的方式配置。

然后就可以在 Agent 里说：_“列出堡垒机会话，然后在 web-01 上看看磁盘占用。”_ Agent 会先调
`list_sessions`，再 `send_command df -h`，读输出、给结论——全程受你的审批模式约束。

### 与插件共享会话

MCP 客户端还会看到两个共享上下文工具：

- `get_shared_context`：读取侧边栏和其他本地 Agent 最近的任务、计划和结果。
- `append_shared_context`：把本地 Agent 的计划、发现或最终结论写回侧边栏。

共享上下文会保存到 `~/.bastion-pilot/shared-context.json`，侧边栏会实时显示来自本地 Agent 的消息。
它只同步对话背景；当前目录、文件和服务状态仍必须重新调用终端工具确认。侧边栏不保留历史：
关闭后消息列表清空，重新打开只显示之后的实时消息（MCP 侧 `get_shared_context` 仍能读到完整记录）。

**审批与上下文侧边栏** — 插件不再提供远程 AI 服务商配置、API Key 聊天模式或聊天输入框。请在
Claude Code / Codex 自己的客户端里对话，并配好 `bastion-pilot mcp`。侧边栏只显示审批卡片和
本地 Agent 写入的只读共享上下文；为识别对话，可在 MCP 进程环境中设置
`BASTION_PILOT_CONVERSATION_ID`（Codex 也会尝试读取 `CODEX_THREAD_ID`）。
所有 Agent 走同一套终端、审批和审计链路。插件不会扫描桌面应用的私有数据库；只有通过 MCP
连接并上报身份的本地 Agent 对话会出现在状态中。

历史记录只作为背景，不代表当前服务器状态。查询当前目录、文件、服务等状态时，需要在本轮重新
发现终端并执行相应命令；如果没有终端、执行失败或被拒绝，应明确提示无法确认，而不是复用旧结果。

## 配置

`~/.bastion-pilot/config.json`（由 `bastion-pilot init` 创建）：

| 键                             | 默认值    | 说明                                                 |
| ------------------------------ | --------- | ---------------------------------------------------- |
| `server.port`                  | `8765`    | daemon 监听端口（始终只绑 `127.0.0.1`）              |
| `security.token`               | 自动生成  | 插件与 MCP Server 的配对 token                       |
| `approval.mode`                | `confirm` | `auto` / `confirm` / `readonly`                      |
| `approval.requireUserApproval` | `true`    | 默认所有命令、按键和文件操作都必须由面板明确批准     |
| `approval.confirmTimeoutMs`    | `120000`  | 审批超时即拒绝                                       |
| `approval.readonlyAllowlist`   | `[]`      | 正则列表；`readonly` 模式下命中的命令放行            |
| `output.maxInlineChars`        | `6000`    | 超过则截断 + 落盘                                    |
| `transcripts.enabled`          | `true`    | 按会话记录终端转录到 `~/.bastion-pilot/transcripts/` |

BastionPilot 已移除 daemon 内置聊天 / 内置 Agent 循环与远程 AI 服务商配置，对话全部发生在外部
MCP 客户端（Claude Code、Codex、豆包工作等）。旧 `config.json` 里遗留的 `providers`、
`activeProviderId`、`agent` 字段在加载时会被自动忽略。

插件侧设置（选项页）：服务地址、配对令牌、**Agent 模式**（审批模式 `approval` / 手工模式
`manual`，默认 `approval`）、已授权站点、每个站点的站点 profile（`generic-xterm` /
`jumpserver` / `anheng-mingyu`）、终端行为开关和可选的延迟输入间隔。插件不保存任何远程 AI
服务商凭据。
审批模式（默认）下终端写入命令每次都必须经过用户批准；手工模式仅由 Agent 在终端页给出建议命令、由你手工敲入，免审批但仍受红线拦截与审计；只读的会话发现和输出读取不会改变服务器状态。

## 常见问题

| 现象                             | 处理                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `doctor` 显示 extension 未连接   | daemon 在跑、`init` 执行过吗？在选项页点 **自动配对**（或手填 token），再点工具栏图标唤醒 service worker。 |
| 工具调用报 "no terminal session" | 授权站点**之后**再打开（或刷新）堡垒机终端标签页；确认 options 里授权过该 origin。                         |
| 输出乱码                         | 你的产品用 JSON/base64 分帧 PTY——复制一个 profile 改 `framer.type`，然后在选项页选用。                     |
| Agent 打字但没反应               | 有些产品在客户端拦截按键；在自定义 profile 里改 `inputMode: "dom"`。                                       |
| 长命令“超时”                     | 不是失败——传更大的 `waitMs`，或让 Agent 拿着返回的 cursor 用 `read_output`/`wait_output` 继续收。          |
| 审批一直不出现                   | 审批会推给插件；检查侧边栏和系统通知，并确认只配对了一个浏览器 profile。                                   |

## 开发

```bash
pnpm install
pnpm all        # build + typecheck + test + lint
pnpm test       # protocol / bridge / extension 各自 vitest 测试
pnpm --filter @bastion-pilot/extension zip   # 插件发布 zip
node scripts/gen-icons.mjs                   # 重新生成图标
```

仓库结构：

```
packages/protocol   通信协议、工具契约、终端文本渲染
packages/bridge     daemon、MCP Server、审批、审计
packages/extension  MV3 插件（拦截器、控制器、worker、侧边栏、选项页）
profiles            适配更多堡垒机产品的说明
```

面向 Agent 的工具契约见 [docs/tools.md](./docs/tools.md)；适配新堡垒机产品见
[profiles/README.md](./profiles/README.md)。

## 安全说明

见 [SECURITY.md](./SECURITY.md)。简版：本地服务只绑 `127.0.0.1` 且需 token；配置/审计/输出文
件 `chmod 600`；审批策略集中强制执行；堡垒机自身的审计轨迹完全不受影响。**遵守公司政策是你
的责任**——包括终端输出是否允许发给云端 LLM。

## 路线图

- [x] 通过终端传文件（`upload_file` / `download_file`，base64 分块）
- [x] iframe 型终端（每个终端 iframe 一个会话）
- [x] 更多站点 profile —— Teleport、齐治、阿里云堡垒机（实验性，欢迎实测反馈）
- [x] mingyu 堡垒机 V2.0 支持（Guacamole 指令流）
- [x] 会话转录回放（`bastion-pilot transcripts`）
- [x] bridge 包已就绪可发布 npm（`pnpm --filter bastion-pilot publish`）
- [ ] 正式发布 npm + `npx bastion-pilot mcp`（需要维护者的 npm 账号）
- [ ] 非 xterm 终端的视觉兜底（Guacamole 类 canvas 流）
- [ ] 单个浏览器 frame 内的多终端

## Contributors

感谢所有贡献者：

- [@yueseqaz](https://github.com/yueseqaz)

## 许可证

[MIT](./LICENSE)
