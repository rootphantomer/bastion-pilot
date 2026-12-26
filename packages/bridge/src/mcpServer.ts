import { randomUUID } from 'node:crypto';
import express from 'express';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  TOOLS,
  REDLINE_POLICY_PROMPT,
  DEFAULT_AGENT_MODE,
  GetConfigResult,
  isToolAllowedInMode,
  toolsForMode,
  type AgentMode,
} from '@bastion-pilot/protocol';
import { loadConfig, resolveHome, type BastionPilotConfig } from './config.js';
import { HubClient, selfCliPath } from './hubClient.js';
import { renderToolResult } from './render.js';
import { createLogger, type Logger } from './logger.js';
import { VERSION } from './version.js';

/**
 * Build a HubClient connected to the local daemon, with the same identity
 * defaults used by the stdio MCP server. The daemon is auto-spawned when the
 * port is not yet listening.
 */
function connectHub(config: BastionPilotConfig, log: Logger): HubClient {
  return new HubClient(
    {
      url: `ws://127.0.0.1:${config.server.port}`,
      token: config.security.token,
      name: 'mcp-server',
      version: VERSION,
      // MCP hosts normally spawn one process per conversation. Preserve that
      // identity so the panel can target one Codex/Claude conversation rather
      // than broadcasting a request to every connected agent.
      agentId:
        process.env.BASTION_PILOT_AGENT_ID ??
        `${process.env.BASTION_PILOT_AGENT_NAME ?? 'mcp'}-${process.pid}`,
      conversationId:
        process.env.BASTION_PILOT_CONVERSATION_ID ??
        process.env.CODEX_THREAD_ID ??
        process.env.CODEX_SESSION_ID ??
        process.env.CLAUDE_SESSION_ID,
      label:
        process.env.BASTION_PILOT_AGENT_LABEL ??
        process.env.CODEX_THREAD_TITLE ??
        process.env.CLAUDE_SESSION_NAME ??
        (process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID ? 'Codex 对话' : undefined),
      spawnDaemon: {
        command: process.execPath,
        args: [selfCliPath(), 'daemon'],
        env: process.env,
      },
    },
    log
  );
}

/**
 * Instructions and tool list are both derived from the agent mode read when
 * the MCP session connects, so the two can never disagree about which mode is active.
 */
export function buildMcpInstructions(mode: AgentMode): string {
  const exposed = toolsForMode(mode).join(', ');
  const modeIntro =
    mode === 'manual'
      ? [
          `Agent execution mode: manual (手工模式). Read from the BastionPilot extension Settings page when this MCP session connected. Only these tools are exposed in this MCP session: ${exposed}.`,
          'Manual mode workflow — the user types EVERY command by hand; you never write to the terminal yourself. Follow this loop:',
          '1. Call list_sessions to find the hooked bastion terminal session and get its sessionId. Always re-check live state with tools; shared context is only background.',
          '2. Call suggest_command once per step with { sessionId, command, note?, timeoutMs? }. Give ONE single-line shell command per call (no newlines, no Markdown code fences). Use note (short Chinese) to explain why this command, what output to look for, and its impact. The command is shown on a floating card in the terminal page; BastionPilot NEVER types it. The call blocks until the user runs it manually and clicks "已执行完，读取结果" (status "confirmed"), clicks "结束引导" (status "cancelled"), or timeoutMs elapses (status "timeout", optional 5000–600000 ms).',
          '3. Analyze the returned output to decide the NEXT command to suggest: on status "confirmed" read text (it includes the echoed command and prompt; exitCode is not captured) and call suggest_command again with the next single command; on status "timeout" the output may be incomplete — ask the user for progress or retry with a longer timeoutMs, never spam identical cards; on status "cancelled" STOP suggesting commands immediately and ask the user how to proceed. Repeat until the problem is solved, then give the user a clear conclusion and write key findings with append_shared_context.',
          '4. send_command, send_key, upload_file and download_file belong to approval mode and are disabled here (the daemon rejects them). Never include passwords, tokens or verification codes in suggested commands or notes; when a password/login prompt appears, ask the user to type it themselves. Never suggest commands that hit ops redlines — suggest_command rejects them immediately without showing a card.',
        ].join('\n')
      : [
          `Agent execution mode: approval (审批模式). Read from the BastionPilot extension Settings page when this MCP session connected. Only these tools are exposed in this MCP session: ${exposed}.`,
          'Approval mode workflow — you execute commands yourself through BastionPilot\'s approval system. Call list_sessions first, then run commands one logical command at a time with send_command (each write goes through the approval policy unless explicitly auto-approved), read the real terminal output before choosing the next step, and use send_key / read_output / wait_output / get_screen as needed. upload_file and download_file handle file transfers with approval.',
          'suggest_command belongs to manual mode (手工模式) and is disabled here (the daemon rejects it). Do NOT call suggest_command. If the user wants to type commands by hand themselves, ask them to switch Agent 工作模式 to 手工模式 in the extension options page and reconnect this MCP session.',
        ].join('\n');

  return [
    'BastionPilot shares conversation context with its browser side panel. At the start of a related task call get_shared_context; after forming a plan or reaching a conclusion call append_shared_context. When a panel user message includes a requestId, echo that requestId in your assistant append_shared_context response so the panel can correlate the reply. Shared context is background only: always call list_sessions and verify live terminal state before reporting current facts.',
    modeIntro,
    `Mode changes mid-session: tool registration and these instructions are fixed for this MCP session. You can call get_config at any time to read the live mode from the daemon. If get_config reports mode !== "${mode}", tell the user that the mode changed in Settings and ask them to reconnect/restart this MCP session so the tools and instructions reload for the new mode.`,
    REDLINE_POLICY_PROMPT,
  ].join('\n\n');
}

/**
 * Read the current agent mode from the daemon at MCP connect time via get_config.
 * Falls back to approval mode (and logs a warning) if the daemon cannot answer
 * within the timeout (e.g. an older daemon build is still running).
 */
export async function fetchAgentModeAtConnect(
  hub: HubClient,
  log: Logger,
  timeoutMs = 5_000
): Promise<AgentMode> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`get_config timed out after ${timeoutMs}ms`)),
        timeoutMs
      );
    });
    const data = await Promise.race([hub.executeTool('mcp', 'get_config', {}), timeout]);
    const parsed = GetConfigResult.safeParse(data);
    if (!parsed.success) {
      log.warn('get_config returned an unexpected payload; falling back to approval mode');
      return DEFAULT_AGENT_MODE;
    }
    return parsed.data.mode;
  } catch (err) {
    log.warn(
      `could not read agent mode via get_config on MCP connect (${(err as Error).message}); ` +
        'falling back to approval mode'
    );
    return DEFAULT_AGENT_MODE;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Register the tools allowed in `mode` on a fresh McpServer, forwarding calls to
 * the shared HubClient. One server instance maps to one transport connection;
 * stdio uses a single long-lived server, while the HTTP entry point creates a
 * per-connection server so stateful sessions do not collide.
 */
export function createMcpServer(
  hub: HubClient,
  mode: AgentMode = DEFAULT_AGENT_MODE
): McpServer {
  const server = new McpServer(
    { name: 'bastion-pilot', version: VERSION },
    { instructions: buildMcpInstructions(mode) }
  );
  for (const tool of TOOLS) {
    if (!isToolAllowedInMode(tool.name, mode)) continue;
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.shape },
      async (params: Record<string, unknown>) => {
        try {
          const data = await hub.executeTool('mcp', tool.name, params);
          return { content: [{ type: 'text', text: renderToolResult(tool.name, data) }] };
        } catch (err) {
          return {
            content: [{ type: 'text', text: `ERROR: ${(err as Error).message}` }],
            isError: true,
          };
        }
      }
    );
  }
  return server;
}

/**
 * `bastion-pilot mcp`: an MCP stdio server that forwards tool calls to the
 * daemon. Spawned by MCP clients (Claude Code, Codex, ...); auto-starts the
 * daemon when nothing is listening yet.
 */
export async function runMcpServer(): Promise<void> {
  const log = createLogger('mcp');
  const { config } = loadConfig(resolveHome());

  const hub = connectHub(config, log);
  await hub.connect();

  const mode = await fetchAgentModeAtConnect(hub, log);
  const server = createMcpServer(hub, mode);
  await server.connect(new StdioServerTransport());
  log.info(`MCP stdio server ready in ${mode} mode (forwarding to daemon)`);

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      hub.close();
      resolve();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.stdin.on('close', shutdown);
  });
}

/** Parse the Bearer credential without regex backtracking on long headers. */
export function bearerToken(header: string): string | undefined {
  const scheme = header.slice(0, 6).toLowerCase();
  const separator = header[6];
  if (scheme !== 'bearer' || (separator !== ' ' && separator !== '\t')) return undefined;
  const token = header.slice(7).trim();
  return token || undefined;
}

/**
 * `bastion-pilot mcp-http`: Streamable HTTP MCP entry for MCP clients that
 * cannot spawn a local stdio subprocess (e.g. desktop office clients that only
 * accept a remote URL). Binds to 127.0.0.1 only; every request must carry the
 * pairing token as a Bearer token. The daemon and approval/audit chain are the
 * same ones used by the stdio entry.
 */
export async function runMcpHttpServer(options: { port?: number } = {}): Promise<http.Server> {
  const log = createLogger('mcp-http');
  const { config } = loadConfig(resolveHome());
  const port = options.port ?? config.server.mcpHttpPort ?? 8766;

  const hub = connectHub(config, log);
  await hub.connect();

  const app = express();
  app.disable('x-powered-by');

  // Bearer-token gate: reuse the daemon pairing token. No token, no tools.
  app.use('/mcp', (req, res, next) => {
    const header = req.headers.authorization ?? '';
    const token = bearerToken(header);
    if (!token || token !== config.security.token) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'unauthorized: invalid or missing Bearer token' },
        id: null,
      });
      return;
    }
    next();
  });

  // Per-connection stateful transport. A new McpServer/transport pair is
  // created for each initialized session; the shared HubClient owns the
  // daemon connection underneath.
  const sessions = new Map<
    string,
    { transport: StreamableHTTPServerTransport; server: McpServer }
  >();

  const attach = async (req: express.Request, res: express.Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    const existing = sessionId ? sessions.get(sessionId) : undefined;

    if (existing) {
      await existing.transport.handleRequest(req, res, req.body);
      return;
    }

    // New session: read the active mode, then initialize a fresh transport and
    // bind a dedicated server. Session callbacks must be supplied through the
    // transport options (the SDK wrapper does not expose them as settable properties).
    const mode = await fetchAgentModeAtConnect(hub, log);
    const server = createMcpServer(hub, mode);
    const session: { transport: StreamableHTTPServerTransport; server: McpServer } = {
      transport: null as unknown as StreamableHTTPServerTransport,
      server,
    };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, session);
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
        void session.transport.close();
      },
    });
    session.transport = transport;
    transport.onerror = (err) => log.error('transport error:', (err as Error).message);
    await server.connect(transport);

    await transport.handleRequest(req, res, req.body);
  };

  app.post('/mcp', (req, res) => void attach(req, res));
  app.get('/mcp', (req, res) => void attach(req, res));
  app.delete('/mcp', (req, res) => void attach(req, res));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve());
  });
  log.info(`MCP Streamable HTTP server ready on http://127.0.0.1:${port}/mcp`);

  const shutdown = () => {
    for (const { transport } of sessions.values()) void transport.close();
    sessions.clear();
    hub.close();
    server.close();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return server;
}
