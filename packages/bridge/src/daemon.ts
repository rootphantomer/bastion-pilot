import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  TOOL_MAP,
  ToolName,
  HUMAN_TYPING_MAX_CONNECTORS,
  countCommandConnectors,
  makeEnvelope,
  parseClientMessage,
  toolSchema,
  DEFAULT_AGENT_MODE,
  isToolAllowedInMode,
  toolsForMode,
  type AgentMode,
  type ClientMessage,
  type SessionInfo,
} from '@bastion-pilot/protocol';
import { configPaths, loadConfig, resolveHome } from './config.js';
import { AuditLogger } from './audit.js';
import { OutputStore } from './outputStore.js';
import { ApprovalEngine, type ApprovalSource } from './approval.js';
import { renderToolResult } from './render.js';
import { FileTransfer, type CommandResultLike, type ReadResultLike } from './fileTransfer.js';
import { TranscriptRecorder } from './transcripts.js';
import { VERSION } from './version.js';
import { createLogger, type Logger } from './logger.js';
import { SharedContext } from './sharedContext.js';

interface Conn {
  id: string;
  role: 'extension' | 'brain';
  name: string;
  version: string;
  agentId?: string;
  conversationId?: string;
  label?: string;
  connectedAt: number;
  ws: WebSocket;
  lastPong: number;
  sessionIds: Set<string>;
  humanTyping?: boolean;
  llmPurpose?: boolean;
  agentMode?: AgentMode;
}

export interface DaemonOptions {
  port?: number;
  configHome?: string;
  log?: Logger;
}

export interface DaemonHandle {
  port: number;
  close(): Promise<void>;
}

const PING_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 65_000;

/** An approval request awaiting a user decision; no history is kept after it is decided. */
interface ApprovalRecord {
  requestId: string;
  source: ApprovalSource;
  tool: string;
  sessionId?: string;
  summary: string;
  purpose?: string;
  requestedAt: number;
}

/**
 * The BastionPilot daemon: a localhost-only WebSocket hub that sits between
 * external brains (MCP server process for Claude Code / Codex / ...) and the
 * browser extension.
 * Enforces approval policy, writes the audit log and truncates oversized
 * terminal output to local files.
 */
export async function startDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const log = opts.log ?? createLogger('daemon');
  const home = opts.configHome ?? resolveHome();
  const { config } = loadConfig(home);
  const paths = configPaths(home);
  const sharedContext = new SharedContext(paths.sharedContext, log);
  const port = opts.port ?? config.server.port;
  const audit = new AuditLogger(paths.auditDir);
  const outputs = new OutputStore(paths.outputsDir, config.output.maxInlineChars);
  const startedAt = Date.now();

  const state = {
    conns: new Map<string, Conn>(),
    extension: null as Conn | null,
    sessions: new Map<string, SessionInfo>(),
    toolPending: new Map<
      string,
      {
        resolve: (data: unknown) => void;
        reject: (e: Error) => void;
        timer: NodeJS.Timeout;
        connId: string;
      }
    >(),
    approvals: new Map<
      string,
      {
        resolve: (ok: boolean) => void;
        timer: NodeJS.Timeout;
        request: ApprovalRecord;
      }
    >(),
  };

  const sendTo = (conn: Conn, type: string, payload: unknown) => {
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(JSON.stringify(makeEnvelope(type, payload)));
    }
  };

  const extensionConns = () => [...state.conns.values()].filter((c) => c.role === 'extension');

  /** Live agent mode reported by the extension's `hello` (default: approval). */
  const currentAgentMode = (): AgentMode => {
    const active = state.extension;
    if (active && active.ws.readyState === WebSocket.OPEN) {
      return active.agentMode ?? DEFAULT_AGENT_MODE;
    }
    const exts = extensionConns()
      .filter((c) => c.ws.readyState === WebSocket.OPEN)
      .sort((a, b) => b.connectedAt - a.connectedAt);
    return exts[0]?.agentMode ?? DEFAULT_AGENT_MODE;
  };

  const finishApproval = (
    requestId: string,
    decision: 'approved' | 'denied' | 'expired'
  ): boolean => {
    const pending = state.approvals.get(requestId);
    if (!pending) return false;
    state.approvals.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(decision === 'approved');
    return true;
  };

  const agentStatus = () => {
    // Options-page helper connections (options-page / options-test) are not
    // local coding agent sessions.
    const brains = [...state.conns.values()].filter(
      (c) => c.role === 'brain' && c.name !== 'options-page' && c.name !== 'options-test'
    );
    const agents = brains.map((brain) => ({
      agentId: brain.agentId ?? brain.id,
      name: brain.name,
      label: brain.label ?? brain.name,
      ...(brain.conversationId ? { conversationId: brain.conversationId } : {}),
      connectedAt: brain.connectedAt,
      lastSeenAt: brain.lastPong,
    }));
    return {
      connected: brains.length > 0,
      brainsConnected: brains.length,
      names: brains.map((brain) => brain.name),
      agents,
    };
  };

  const broadcastAgentStatus = () => {
    const status = agentStatus();
    for (const ext of extensionConns()) sendTo(ext, 'agent_status', status);
  };

  /** Notify MCP clients so their live tool list follows mode switches. */
  const broadcastAgentMode = (mode: AgentMode) => {
    for (const conn of state.conns.values()) {
      if (conn.role === 'brain') sendTo(conn, 'agent_mode_changed', { mode });
    }
  };

  sharedContext.subscribe((event) => {
    for (const ext of extensionConns()) sendTo(ext, 'shared_context_event', event);
  });

  const approvalEngine = new ApprovalEngine(
    config.approval,
    async (req) => {
      const ext = state.extension;
      if (!ext) {
        log.warn('approval requested but no extension is connected — denying');
        return false;
      }
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(
          () => finishApproval(req.requestId, 'expired'),
          Math.max(1_000, req.expiresAt - Date.now())
        );
        state.approvals.set(req.requestId, {
          resolve,
          timer,
          request: {
            requestId: req.requestId,
            source: req.source,
            tool: req.tool,
            ...(req.sessionId ? { sessionId: req.sessionId } : {}),
            summary: req.summary,
            ...(req.purpose ? { purpose: req.purpose } : {}),
            requestedAt: Date.now(),
          },
        });
        ext.ws.send(JSON.stringify(makeEnvelope('approval_request', req)));
      });
    },
    () => state.extension?.llmPurpose === true
  );

  const pickExtension = (sessionId?: string): Conn | null => {
    const exts = extensionConns();
    if (exts.length === 0) return null;
    if (sessionId) {
      const owner = exts.find((c) => c.sessionIds.has(sessionId));
      if (owner) return owner;
    }
    return exts[0] ?? null;
  };

  const auditAppend = async (partial: {
    ok: boolean;
    error?: string;
    redlineIds?: string[];
    exitCode?: number | null;
    outputChars?: number;
    outputFile?: string;
    params: unknown;
    sessionId?: string;
    source: string;
    tool: string;
    startedAt: number;
  }) => {
    audit.append({
      ts: new Date().toISOString(),
      kind: 'tool_call',
      source: partial.source,
      tool: partial.tool,
      sessionId: partial.sessionId,
      params: partial.params,
      ok: partial.ok,
      durationMs: Date.now() - partial.startedAt,
      error: partial.error,
      redlineIds: partial.redlineIds,
      exitCode: partial.exitCode,
      outputChars: partial.outputChars,
      outputFile: partial.outputFile,
    });
    await audit.flush();
  };

  const transcripts = new TranscriptRecorder(paths.transcriptsDir);

  /** Send a tool call to the browser without approval/audit — used internally
   * by file transfers after the umbrella tool was already approved. */
  const routeToExtension = async (
    sessionId: string | undefined,
    tool: string,
    params: Record<string, unknown>,
    source: 'mcp' | 'agent' | 'panel'
  ): Promise<unknown> => {
    // An empty registry is a valid result for list_sessions. Avoid waiting on
    // the MV3 service worker when no terminal is hooked (it may be suspended).
    if (tool === ToolName.ListSessions && state.sessions.size === 0) {
      return { sessions: [] };
    }
    const ext = pickExtension(sessionId);
    if (!ext) {
      throw new Error(
        'No bastion terminal session is connected. Open a bastion web-terminal tab in the ' +
          'browser (with the BastionPilot extension granted for that site) and retry.'
      );
    }
    const callId = crypto.randomUUID();
    const timeoutMs =
      tool === ToolName.SendCommand ||
      tool === ToolName.WaitOutput ||
      tool === ToolName.SuggestCommand
        ? 660_000
        : 120_000;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.toolPending.delete(callId);
        reject(new Error(`tool ${tool} timed out in the browser after ${timeoutMs}ms`));
      }, timeoutMs);
      state.toolPending.set(callId, { resolve, reject, timer, connId: ext.id });
      sendTo(ext, 'tool_call', { callId, source, tool, params });
    });
  };

  const recordTranscript = (
    sessionId: string | undefined,
    source: string,
    tool: string,
    exitCode: number | undefined,
    text: string | undefined
  ) => {
    if (!config.transcripts.enabled || !sessionId) return;
    transcripts.append({
      ts: new Date().toISOString(),
      source,
      tool,
      sessionId,
      exitCode,
      text,
    });
  };

  /** Internal send_command/read_output pair backing file transfers. */
  const makeFileTransfer = (sid: string): FileTransfer =>
    new FileTransfer(
      async (command, opts) => {
        const data = await routeToExtension(
          sid,
          ToolName.SendCommand,
          // `internal` is dropped by SendCommandParams validation for client
          // calls, so it only marks the daemon's own transfer staging commands
          // (they skip the human-typing wait).
          { command, waitMs: opts?.waitMs, internal: true },
          'agent'
        );
        return data as CommandResultLike;
      },
      async (cursor, maxChars) => {
        const data = await routeToExtension(
          sid,
          ToolName.ReadOutput,
          { cursor, maxChars },
          'agent'
        );
        return data as ReadResultLike;
      }
    );

  const transferAuditParams = (tool: string, params: Record<string, unknown>) => {
    if (tool === ToolName.UploadFile) {
      return {
        localPath: params.localPath,
        remotePath: params.remotePath,
        overwrite: params.overwrite,
      };
    }
    return { remotePath: params.remotePath, localPath: params.localPath };
  };

  const handleFileTransfer = async (
    source: 'mcp' | 'agent' | 'panel',
    tool: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
    t0: number
  ): Promise<unknown> => {
    const sid = params.sessionId as string;
    const transfer = makeFileTransfer(sid);

    if (tool === ToolName.DownloadFile) {
      const remotePath = params.remotePath as string;
      const data = await transfer.download(remotePath);
      let localPath =
        typeof params.localPath === 'string' && params.localPath.trim().length > 0
          ? params.localPath
          : '';
      if (!localPath) {
        const base = path.basename(remotePath) || 'download.bin';
        localPath = path.join(
          paths.downloadsDir,
          `${new Date().toISOString().replace(/[:.]/g, '-')}-${base}`
        );
      }
      await fsp.mkdir(path.dirname(localPath), { recursive: true });
      await fsp.writeFile(localPath, data, { mode: 0o600 });
      await auditAppend({
        ok: true,
        params: { remotePath, localPath, bytes: data.length },
        sessionId,
        source,
        tool,
        startedAt: t0,
      });
      recordTranscript(
        sessionId,
        source,
        tool,
        0,
        `downloaded ${remotePath} (${data.length} bytes) -> ${localPath}`
      );
      return { localPath, bytes: data.length };
    }

    // UploadFile
    const localPath = params.localPath as string;
    const remotePath = params.remotePath as string;
    const overwrite = params.overwrite === true;
    const data = await fsp.readFile(localPath);
    const bytes = await transfer.upload(data, remotePath, overwrite);
    await auditAppend({
      ok: true,
      params: { localPath, remotePath, bytes, overwrite },
      sessionId,
      source,
      tool,
      startedAt: t0,
    });
    recordTranscript(
      sessionId,
      source,
      tool,
      0,
      `uploaded ${localPath} -> ${remotePath} (${bytes} bytes)`
    );
    return { remotePath, bytes };
  };

  const executeTool = async (
    source: 'mcp' | 'agent' | 'panel',
    tool: string,
    rawParams: unknown,
    context: { agentId?: string } = {}
  ): Promise<unknown> => {
    if (!TOOL_MAP.has(tool as ToolName)) throw new Error(`unknown tool: ${tool}`);
    const agentMode = currentAgentMode();
    if (!isToolAllowedInMode(tool as ToolName, agentMode)) {
      const t0 = Date.now();
      const reason =
        agentMode === 'manual'
          ? `${tool} is disabled in manual mode (手工模式); it belongs to approval mode. ` +
            'Use suggest_command to give the user one command at a time to type by hand, ' +
            'and call get_config to re-check the active mode. MCP tools update automatically when ' +
            'the user switches Agent 工作模式 in Settings; no MCP reconnect is needed.'
          : `${tool} is only available in manual mode (手工模式) and is disabled in approval mode (审批模式). ` +
            'In approval mode run commands with send_command / send_key (subject to approval policy), ' +
            'or ask the user to switch to 手工模式 in the extension options page; MCP tools update ' +
            'automatically without reconnecting the MCP session.';
      const rawRecord = (rawParams ?? {}) as Record<string, unknown>;
      await auditAppend({
        ok: false,
        error: `blocked by agent mode (${agentMode}): ${reason}`,
        params: rawParams ?? {},
        sessionId: typeof rawRecord.sessionId === 'string' ? rawRecord.sessionId : undefined,
        source,
        tool,
        startedAt: t0,
      });
      throw new Error(`Blocked by agent mode (${agentMode}): ${reason}`);
    }
    const parsed = toolSchema(tool as ToolName).safeParse(rawParams ?? {});
    if (!parsed.success) {
      throw new Error(
        `invalid params for ${tool}: ${parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`
      );
    }
    const params = parsed.data as Record<string, unknown>;
    if (tool === ToolName.GetConfig) {
      return {
        mode: agentMode,
        approval: {
          mode: config.approval.mode,
          requireUserApproval:
            config.approval.requireUserApproval === true ||
            (config.approval.requireUserApproval === undefined && config.approval.mode === 'confirm'),
        },
        tools: toolsForMode(agentMode),
      };
    }
    if (tool === ToolName.GetSharedContext) {
      const requestedAgent =
        typeof params.targetAgentId === 'string' ? params.targetAgentId : context.agentId;
      return {
        entries: requestedAgent
          ? sharedContext.recentForAgent(requestedAgent, params.limit as number | undefined)
          : sharedContext.recent(params.limit as number | undefined),
      };
    }
    if (tool === ToolName.AppendSharedContext) {
      const entry = sharedContext.append({
        source: source === 'mcp' ? 'mcp' : 'agent',
        role: params.role as 'user' | 'assistant' | 'tool' | 'note',
        content: params.content as string,
        targetAgentId:
          typeof params.targetAgentId === 'string'
            ? params.targetAgentId
            : source === 'mcp'
              ? context.agentId
              : undefined,
        requestId: typeof params.requestId === 'string' ? params.requestId : undefined,
      });
      return { entry };
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
    const t0 = Date.now();

    const humanTyping = pickExtension(sessionId)?.humanTyping === true;
    if (
      humanTyping &&
      (source === 'mcp' || source === 'agent') &&
      tool === ToolName.SendCommand &&
      typeof params.command === 'string'
    ) {
      const connectors = countCommandConnectors(params.command);
      if (connectors > HUMAN_TYPING_MAX_CONNECTORS) {
        const reason =
          `简短命令和延迟输入已开启：单条命令最多 ${HUMAN_TYPING_MAX_CONNECTORS} 个连接符` +
          `（&&、||、;、|、&、换行各算 1 个），当前 ${connectors} 个。` +
          '请拆成多条命令逐条执行。';
        await auditAppend({
          ok: false,
          error: `blocked: ${reason}`,
          params,
          sessionId,
          source,
          tool,
          startedAt: t0,
        });
        throw new Error(`Blocked by approval policy: ${reason}`);
      }
    }

    const decision = await approvalEngine.check(source, tool, params);
    if (!decision.approved) {
      await auditAppend({
        ok: false,
        error: `blocked: ${decision.reason}`,
        redlineIds: decision.redlineIds,
        params,
        sessionId,
        source,
        tool,
        startedAt: t0,
      });
      throw new Error(`Blocked by approval policy: ${decision.reason}`);
    }

    // File transfers orchestrate several terminal round trips themselves.
    if (tool === ToolName.UploadFile || tool === ToolName.DownloadFile) {
      try {
        const result = await handleFileTransfer(source, tool, params, sessionId, t0);
        return result;
      } catch (err) {
        await auditAppend({
          ok: false,
          error: (err as Error).message,
          redlineIds: decision.redlineIds,
          params: transferAuditParams(tool, params),
          sessionId,
          source,
          tool,
          startedAt: t0,
        });
        throw err;
      }
    }

    let data: unknown;
    try {
      data = await routeToExtension(sessionId, tool, params, source);
    } catch (err) {
      await auditAppend({
        ok: false,
        error: (err as Error).message,
        redlineIds: decision.redlineIds,
        params,
        sessionId,
        source,
        tool,
        startedAt: t0,
      });
      throw err;
    }

    // Bound oversized terminal output and persist the full text locally.
    const result = data;
    if (result && typeof result === 'object') {
      const record = result as Record<string, unknown>;
      for (const field of ['text', 'screen'] as const) {
        if (typeof record[field] === 'string') {
          const processed = await outputs.process(record[field] as string, tool);
          record[field] = processed.text;
          if (processed.file) record.outputFile = processed.file;
        }
      }
    }

    await auditAppend({
      ok: true,
      redlineIds: decision.redlineIds,
      exitCode:
        typeof (result as Record<string, unknown>)?.exitCode === 'number'
          ? ((result as Record<string, unknown>).exitCode as number)
          : undefined,
      outputChars:
        typeof (result as Record<string, unknown>)?.text === 'string'
          ? ((result as Record<string, unknown>).text as string).length
          : undefined,
      outputFile: (result as Record<string, unknown>)?.outputFile as string | undefined,
      params,
      sessionId,
      source,
      tool,
      startedAt: t0,
    });
    recordTranscript(
      sessionId,
      source,
      tool,
      (result as Record<string, unknown>)?.exitCode as number | undefined,
      ((result as Record<string, unknown>)?.text ?? (result as Record<string, unknown>)?.screen) as
        string | undefined
    );
    if (source === 'mcp') {
      sharedContext.append({
        source: 'mcp',
        role: 'tool',
        content: `${tool}\n${renderToolResult(tool, result)}`,
        targetAgentId: context.agentId,
      });
    }
    return result;
  };

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/pair' || url === '/pair/') {
      const origin = req.headers.origin;
      const host = req.headers.host ?? '';
      const originOk =
        origin === undefined ||
        origin === 'null' ||
        /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
      if (
        req.method !== 'GET' ||
        req.headers['x-bastion-pilot-pair'] !== '1' ||
        !originOk ||
        (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`)
      ) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      // A web page cannot send the custom header without a successful CORS
      // preflight, and OPTIONS is rejected above. Extension service workers
      // may omit Origin entirely, so it is optional here. /health exposes no token.
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        vary: 'Origin',
        'cache-control': 'no-store',
      };
      if (origin !== undefined) headers['access-control-allow-origin'] = origin;
      res.writeHead(200, headers);
      res.end(JSON.stringify({ token: config.security.token, version: VERSION }));
      return;
    }
    if (url === '/health' || url === '/health/') {
      const body = JSON.stringify({
        ok: true,
        name: 'bastion-pilot',
        version: VERSION,
        port: actualPort,
        extensionConnected: extensionConns().length > 0,
        brainsConnected: [...state.conns.values()].filter((c) => c.role === 'brain').length,
        // Only a count: session URLs may carry bastion tokens in query
        // strings and /health is readable by any local process.
        sessionCount: state.sessions.size,
        approvalMode: config.approval.mode,
        agentMode: currentAgentMode(),
        uptimeS: Math.round((Date.now() - startedAt) / 1000),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  const wss = new WebSocketServer({ server });

  wss.on('connection', (ws) => {
    let conn: Conn | null = null;
    ws.on('message', (raw: RawData) => {
      const text = Array.isArray(raw) ? Buffer.concat(raw).toString('utf8') : raw.toString();
      const parsed = parseClientMessage(safeJson(text));
      if (!parsed.ok) {
        ws.send(JSON.stringify(makeEnvelope('error', { message: `bad message: ${parsed.error}` })));
        return;
      }
      const msg = parsed.message;
      if (!conn) {
        if (msg.type !== 'hello') {
          ws.send(JSON.stringify(makeEnvelope('error', { message: 'expected hello first' })));
          ws.close();
          return;
        }
        if (msg.payload.token !== config.security.token) {
          ws.send(
            JSON.stringify(
              makeEnvelope('error', {
                message:
                  'invalid token — run `bastion-pilot init` and copy the token into the extension options page',
              })
            )
          );
          ws.close();
          return;
        }
        const modeBefore = currentAgentMode();
        conn = {
          id: crypto.randomUUID(),
          role: msg.payload.role,
          name: msg.payload.name,
          version: msg.payload.version,
          ws,
          lastPong: Date.now(),
          sessionIds: new Set(),
          agentId: msg.payload.agentId,
          conversationId: msg.payload.conversationId,
          label: msg.payload.label,
          humanTyping: msg.payload.humanTyping === true,
          llmPurpose: msg.payload.llmPurpose === true,
          ...(msg.payload.agentMode ? { agentMode: msg.payload.agentMode } : {}),
          connectedAt: Date.now(),
        };
        state.conns.set(conn.id, conn);
        if (conn.role === 'extension') state.extension = conn;
        log.info(`${conn.role} connected: ${conn.name} v${conn.version}`);
        const modeAfter = currentAgentMode();
        sendTo(conn, 'welcome', {
          daemonVersion: VERSION,
          sessions: [...state.sessions.values()],
          agentMode: modeAfter,
        });
        if (conn.role === 'extension') {
          sendTo(conn, 'agent_status', agentStatus());
          if (modeAfter !== modeBefore) broadcastAgentMode(modeAfter);
        } else {
          broadcastAgentStatus();
        }
        return;
      }
      handleClientMessage(conn, msg);
    });
    ws.on('close', () => {
      if (!conn) return;
      // The closing socket is already CLOSED, so currentAgentMode() would skip it.
      const modeBefore =
        conn.role === 'extension' && state.extension === conn
          ? conn.agentMode ?? DEFAULT_AGENT_MODE
          : currentAgentMode();
      state.conns.delete(conn.id);
      if (state.extension === conn) state.extension = null;
      // Fail any in-flight tool calls that were routed to this connection
      // instead of leaving them hanging until the timeout.
      for (const [callId, pending] of [...state.toolPending]) {
        if (pending.connId !== conn.id) continue;
        state.toolPending.delete(callId);
        clearTimeout(pending.timer);
        pending.reject(new Error('the browser disconnected while the tool was running'));
      }
      log.info(`${conn.role} disconnected: ${conn.name}`);
      if (conn.role === 'brain') broadcastAgentStatus();
      if (conn.role === 'extension') {
        const modeAfter = currentAgentMode();
        if (modeAfter !== modeBefore) broadcastAgentMode(modeAfter);
      }
    });
    ws.on('error', () => {
      /* close event handles cleanup */
    });
  });

  const handleClientMessage = async (conn: Conn, msg: ClientMessage) => {
    switch (msg.type) {
      case 'pong': {
        conn.lastPong = Date.now();
        break;
      }
      case 'tool_result': {
        const pending = state.toolPending.get(msg.payload.callId);
        if (!pending) break;
        state.toolPending.delete(msg.payload.callId);
        clearTimeout(pending.timer);
        if (msg.payload.ok) pending.resolve(msg.payload.data ?? {});
        else pending.reject(new Error(msg.payload.error || 'tool failed in the browser'));
        break;
      }
      case 'sessions_update': {
        state.sessions = new Map(msg.payload.sessions.map((s) => [s.sessionId, s]));
        conn.sessionIds = new Set(msg.payload.sessions.map((s) => s.sessionId));
        if (conn.role === 'extension') state.extension = conn;
        break;
      }
      case 'tool_call': {
        // From a brain client (MCP process): execute locally and send the
        // result back over the same connection.
        if (conn.role !== 'brain') {
          sendTo(conn, 'error', { message: 'only brain clients may request tool calls' });
          break;
        }
        const { callId } = msg.payload;
        try {
          const data = await executeTool(msg.payload.source, msg.payload.tool, msg.payload.params, {
            agentId: conn.agentId,
          });
          sendTo(conn, 'tool_result', { callId, ok: true, data });
        } catch (err) {
          sendTo(conn, 'tool_result', { callId, ok: false, error: (err as Error).message });
        }
        break;
      }
      case 'shared_context_append': {
        if (conn.role !== 'extension') {
          sendTo(conn, 'error', { message: 'only the browser panel may append panel messages' });
          break;
        }
        sharedContext.append({
          source: 'panel',
          role: msg.payload.role,
          content: msg.payload.content,
          chatId: msg.payload.chatId,
          targetAgentId: msg.payload.targetAgentId,
          requestId: msg.payload.requestId,
        });
        break;
      }
      case 'shared_context_get': {
        sendTo(conn, 'shared_context_replay', {
          entries: msg.payload.targetAgentId
            ? sharedContext.recentForAgent(msg.payload.targetAgentId, msg.payload.limit)
            : sharedContext.recent(msg.payload.limit),
        });
        break;
      }
      case 'approval_response': {
        finishApproval(msg.payload.requestId, msg.payload.approved ? 'approved' : 'denied');
        break;
      }
      default:
        break;
    }
  };

  const pingTimer = setInterval(() => {
    const now = Date.now();
    for (const conn of [...state.conns.values()]) {
      if (now - conn.lastPong > PONG_TIMEOUT_MS) {
        log.warn(`terminating unresponsive ${conn.role}: ${conn.name}`);
        state.conns.delete(conn.id);
        if (state.extension === conn) state.extension = null;
        conn.ws.terminate();
        continue;
      }
      sendTo(conn, 'ping', {});
    }
  }, PING_INTERVAL_MS);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;

  log.info(
    `daemon listening on ws://127.0.0.1:${actualPort} (approval mode: ${config.approval.mode}, v${VERSION})`
  );

  const close = async (): Promise<void> => {
    clearInterval(pingTimer);
    for (const requestId of [...state.approvals.keys()]) finishApproval(requestId, 'expired');
    for (const [, p] of state.toolPending) {
      clearTimeout(p.timer);
      p.reject(new Error('daemon shutting down'));
    }
    const closed = new Promise<void>((resolve) => wss.close(() => resolve()));
    server.close();
    for (const conn of [...state.conns.values()]) conn.ws.terminate();
    await closed;
  };

  return { port: actualPort, close };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
