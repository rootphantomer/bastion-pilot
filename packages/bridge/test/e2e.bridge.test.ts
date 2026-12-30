import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { makeEnvelope, type SessionInfo } from '@bastion-pilot/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultConfig, saveConfig } from '../src/config.js';
import { startDaemon } from '../src/daemon.js';
import { HubClient } from '../src/hubClient.js';

type BpPayload = Record<string, unknown>;
type BpMessage = { type: string; payload: BpPayload };
import { createLogger } from '../src/logger.js';

const TOKEN = 'e2e-test-token-0123456789abcdef';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bp-e2e-'));
}

function makeHome(approvalMode: 'auto' | 'confirm' | 'readonly'): string {
  const home = tmpDir();
  const cfg = defaultConfig();
  cfg.security.token = TOKEN;
  cfg.approval.mode = approvalMode;
  cfg.approval.requireUserApproval = approvalMode === 'confirm';
  cfg.approval.confirmTimeoutMs = 5_000;
  cfg.output.maxInlineChars = 2_000;
  cfg.server.port = 0;
  saveConfig(cfg, home);
  return home;
}

class FakeExtension {
  private ws: WebSocket;
  private received: BpMessage[] = [];
  private waiters: Array<{ type: string; resolve: (m: BpMessage) => void }> = [];
  onToolCall?: (call: { callId: string; tool: string; params: BpPayload }) => void;
  onApprovalRequest?: (req: { requestId: string; summary: string }) => void;
  readonly welcome: Promise<void>;

  constructor(url: string, opts: { humanTyping?: boolean; agentMode?: 'approval' | 'manual' } = {}) {
    this.ws = new WebSocket(url);
    this.welcome = new Promise<void>((resolve, reject) => {
      this.ws.on('error', reject);
      this.ws.on('open', () => {
        this.send('hello', {
          token: TOKEN,
          role: 'extension',
          name: 'fake-ext',
          version: '0',
          humanTyping: opts.humanTyping === true,
          ...(opts.agentMode ? { agentMode: opts.agentMode } : {}),
        });
      });
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as BpMessage;
        if (msg.type === 'welcome') resolve();
        this.dispatch(msg);
      });
    });
  }

  private dispatch(msg: BpMessage) {
    this.received.push(msg);
    if (msg.type === 'ping') this.send('pong', {});
    if (msg.type === 'tool_call')
      this.onToolCall?.(
        msg.payload as unknown as { callId: string; tool: string; params: BpPayload }
      );
    if (msg.type === 'approval_request')
      this.onApprovalRequest?.(msg.payload as unknown as { requestId: string; summary: string });
    const idx = this.waiters.findIndex((w) => w.type === msg.type);
    if (idx >= 0) {
      const w = this.waiters.splice(idx, 1)[0];
      if (w) w.resolve(msg);
    }
  }

  send(type: string, payload: unknown) {
    this.ws.send(JSON.stringify(makeEnvelope(type, payload)));
  }

  sendSessions(sessions: SessionInfo[]) {
    this.send('sessions_update', { sessions });
  }

  replyTool(callId: string, data: unknown) {
    this.send('tool_result', { callId, ok: true, data });
  }

  replyToolError(callId: string, error: string) {
    this.send('tool_result', { callId, ok: false, error });
  }

  replyApproval(requestId: string, approved: boolean) {
    this.send('approval_response', { requestId, approved });
  }

  wait(type: string, timeoutMs = 4_000): Promise<BpMessage> {
    const existing = this.received.find((m) => m.type === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
      this.waiters.push({
        type,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  last(type: string): BpMessage | undefined {
    return [...this.received].reverse().find((msg) => msg.type === type);
  }

  close() {
    this.ws.close();
  }
}

const session: SessionInfo = {
  sessionId: 'sess_1',
  title: 'web-01 via JumpServer',
  url: 'https://bastion.example.com/koko/',
  profileId: 'generic-xterm',
  state: 'active',
  createdAt: Date.now(),
  lastActivityAt: Date.now(),
};

function logger() {
  return createLogger('e2e');
}

describe('daemon e2e', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.reverse()) await fn();
    cleanups.length = 0;
  });

  async function boot(
    approvalMode: 'auto' | 'confirm' | 'readonly',
    opts: { humanTyping?: boolean; agentMode?: 'approval' | 'manual' } = {}
  ) {
    const home = makeHome(approvalMode);
    const daemon = await startDaemon({ configHome: home });
    const url = `ws://127.0.0.1:${daemon.port}`;
    const ext = new FakeExtension(url, opts);
    await ext.welcome;
    const brain = new HubClient({ url, token: TOKEN, name: 'test-brain', version: '0' }, logger());
    await brain.connect();
    cleanups.push(async () => {
      brain.close();
      ext.close();
      await daemon.close();
    });
    return { home, daemon, url, ext, brain };
  }

  it('routes tool calls to the extension and returns results', async () => {
    const { ext, brain } = await boot('auto');
    ext.sendSessions([session]);
    await new Promise((r) => setTimeout(r, 50));

    ext.onToolCall = (call) => {
      expect(call.tool).toBe('list_sessions');
      ext.replyTool(call.callId, { sessions: [session] });
    };
    const result = (await brain.executeTool('mcp', 'list_sessions', {})) as {
      sessions: SessionInfo[];
    };
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]!.sessionId).toBe('sess_1');
  });

  it('shares conversation context between MCP and the daemon', async () => {
    const { home, brain } = await boot('auto');
    const appended = (await brain.executeTool('mcp', 'append_shared_context', {
      role: 'note',
      content: 'MCP agent plan: inspect the current service status.',
    })) as { entry: { source: string; content: string } };
    expect(appended.entry.source).toBe('mcp');
    const context = (await brain.executeTool('mcp', 'get_shared_context', { limit: 10 })) as {
      entries: Array<{ content: string }>;
    };
    expect(context.entries.at(-1)?.content).toContain('current service status');
    expect(fs.existsSync(path.join(home, 'shared-context.json'))).toBe(true);
  });

  it('rejects AI commands with more than 2 connectors when human typing is on', async () => {
    const { ext, brain } = await boot('confirm', { humanTyping: true });
    ext.onToolCall = (call) =>
      ext.replyTool(call.callId, {
        status: 'completed',
        exitCode: 0,
        cursor: 1,
        text: '',
        hasMore: false,
      });
    await expect(
      brain.executeTool('mcp', 'send_command', {
        sessionId: 'sess_1',
        command: 'cd /tmp && ls -la && echo hi | head -1',
      })
    ).rejects.toThrow(/连接符/);
    expect(ext.last('approval_request')).toBeUndefined();

    ext.onApprovalRequest = (req) => ext.replyApproval(req.requestId, true);
    await expect(
      brain.executeTool('mcp', 'send_command', {
        sessionId: 'sess_1',
        command: 'cd /tmp && ls -la | head -1',
      })
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  it('propagates tool errors from the browser', async () => {
    const { ext, brain } = await boot('auto');
    ext.onToolCall = (call) => ext.replyToolError(call.callId, 'terminal not ready');
    await expect(brain.executeTool('mcp', 'get_screen', { sessionId: 'sess_1' })).rejects.toThrow(
      /terminal not ready/
    );
  });

  it('rejects unknown tools and invalid params', async () => {
    const { brain } = await boot('auto');
    await expect(brain.executeTool('mcp', 'does_not_exist', {})).rejects.toThrow(/unknown tool/);
    await expect(brain.executeTool('mcp', 'send_command', { sessionId: 's' })).rejects.toThrow(
      /invalid params/
    );
  });

  it('routes suggest_command without approval cards in strict confirm mode and never routes redlines', async () => {
    const { ext, brain } = await boot('confirm', { agentMode: 'manual' });
    ext.sendSessions([session]);

    let suggestCalls = 0;
    ext.onToolCall = (call) => {
      if (call.tool === 'suggest_command') {
        suggestCalls++;
        ext.replyTool(call.callId, {
          status: 'confirmed',
          nextCursor: 42,
          text: 'user@host:~# df -h\r\n/dev/sda1 20G\r\n',
          hasMore: false,
        });
        return;
      }
      ext.replyToolError(call.callId, `unexpected tool ${call.tool}`);
    };

    const result = (await brain.executeTool('mcp', 'suggest_command', {
      sessionId: 'sess_1',
      command: 'df -h',
      note: '查看磁盘使用情况',
    })) as { status: string; nextCursor: number; text: string };
    expect(result.status).toBe('confirmed');
    expect(result.nextCursor).toBe(42);
    expect(result.text).toContain('/dev/sda1 20G');
    expect(suggestCalls).toBe(1);
    expect(ext.last('approval_request')).toBeUndefined();

    for (const command of [
      'reboot',
      'rm -rf /var/lib/app',
      'bash -c "echo > /dev/tcp/10.0.0.1/443"',
    ]) {
      await expect(
        brain.executeTool('mcp', 'suggest_command', { sessionId: 'sess_1', command })
      ).rejects.toThrow(/redline/i);
    }
    // Redline suggestions never reached the extension (so no card could be shown).
    expect(suggestCalls).toBe(1);
    expect(ext.last('approval_request')).toBeUndefined();
  });

  it('serves get_config locally and enforces strict mode isolation across live mode changes', async () => {
    const { ext, brain, daemon, url } = await boot('auto');
    const modeChanges: string[] = [];
    brain.onAgentModeChange((mode) => modeChanges.push(mode));

    // Approval mode (extension default): get_config is answered by the daemon itself.
    let extToolCalls = 0;
    ext.onToolCall = (call) => {
      extToolCalls++;
      ext.replyToolError(call.callId, `unexpected extension call ${call.tool}`);
    };
    const approvalCfg = (await brain.executeTool('mcp', 'get_config', {})) as {
      mode: string;
      tools: string[];
    };
    expect(approvalCfg.mode).toBe('approval');
    expect(approvalCfg.tools).toContain('send_command');
    expect(approvalCfg.tools).not.toContain('suggest_command');
    expect(extToolCalls).toBe(0);

    await expect(
      brain.executeTool('mcp', 'suggest_command', { sessionId: 'sess_1', command: 'ls' })
    ).rejects.toThrow(/Blocked by agent mode \(approval\)/);
    expect(extToolCalls).toBe(0);
    expect(ext.last('approval_request')).toBeUndefined();

    // Switch to manual mode: extension reconnects and announces agentMode in hello.
    ext.close();
    const manualExt = new FakeExtension(
      `ws://127.0.0.1:${daemon.port}`,
      { agentMode: 'manual' }
    );
    cleanups.push(async () => manualExt.close());
    await manualExt.welcome;
    await expect.poll(() => modeChanges).toEqual(['manual']);

    const manualCfg = (await brain.executeTool('mcp', 'get_config', {})) as {
      mode: string;
      tools: string[];
    };
    expect(manualCfg.mode).toBe('manual');
    expect(manualCfg.tools).toContain('suggest_command');
    expect(manualCfg.tools).not.toContain('send_command');

    let manualExtCalls = 0;
    manualExt.onToolCall = (call) => {
      manualExtCalls++;
      if (call.tool === 'suggest_command') {
        manualExt.replyTool(call.callId, {
          status: 'confirmed',
          nextCursor: 10,
          text: 'user@host:~$ df -h\r\n/dev/sda1 20G\r\n',
          hasMore: false,
        });
        return;
      }
      manualExt.replyToolError(call.callId, `unexpected tool ${call.tool}`);
    };

    for (const writeTool of ['send_command', 'send_key', 'upload_file', 'download_file']) {
      const params =
        writeTool === 'send_command'
          ? { sessionId: 'sess_1', command: 'ls' }
          : writeTool === 'send_key'
            ? { sessionId: 'sess_1', key: 'ctrl+c' }
            : writeTool === 'upload_file'
              ? { sessionId: 'sess_1', localPath: 'C:/tmp/a.txt', remotePath: '/tmp/a.txt' }
              : { sessionId: 'sess_1', remotePath: '/tmp/a.txt', localPath: 'C:/tmp/b.txt' };
      await expect(brain.executeTool('mcp', writeTool, params)).rejects.toThrow(
        /Blocked by agent mode \(manual\)/
      );
    }
    expect(manualExtCalls).toBe(0);
    expect(manualExt.last('approval_request')).toBeUndefined();

    // suggest_command works in manual mode and reaches the extension.
    const suggested = (await brain.executeTool('mcp', 'suggest_command', {
      sessionId: 'sess_1',
      command: 'df -h',
    })) as { status: string };
    expect(suggested.status).toBe('confirmed');
    expect(manualExtCalls).toBe(1);

    const health = (await (
      await fetch(`http://127.0.0.1:${daemon.port}/health`)
    ).json()) as { agentMode: string };
    expect(health.agentMode).toBe('manual');

    // Switch back to approval mode: the same MCP client gets the live change.
    manualExt.close();
    await expect.poll(() => modeChanges).toEqual(['manual', 'approval']);
    await expect(
      brain.executeTool('mcp', 'suggest_command', { sessionId: 'sess_1', command: 'ls' })
    ).rejects.toThrow(/Blocked by agent mode \(approval\)/);

    const approvalExt = new FakeExtension(url, { agentMode: 'approval' });
    cleanups.push(async () => approvalExt.close());
    await approvalExt.welcome;
    expect(modeChanges).toEqual(['manual', 'approval']);
  });

  it('saves oversized output to a file and reports the path', async () => {
    const { ext, brain, home } = await boot('auto');
    ext.onToolCall = (call) => {
      ext.replyTool(call.callId, {
        status: 'completed',
        exitCode: 0,
        cursor: 99,
        text: 'line\n'.repeat(1000),
        hasMore: false,
      });
    };
    const result = (await brain.executeTool('mcp', 'send_command', {
      sessionId: 'sess_1',
      command: 'cat big.log',
    })) as { text: string; outputFile?: string };
    expect(result.outputFile).toBeTruthy();
    expect(result.text).toContain('truncated');
    expect(fs.statSync(result.outputFile!).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(home, 'outputs'))).toHaveLength(1);
  });

  it('writes an audit log entry for every executed tool call', async () => {
    const { ext, brain, home } = await boot('auto');
    ext.onToolCall = (call) => ext.replyTool(call.callId, { ok: true });
    await brain.executeTool('mcp', 'get_screen', { sessionId: 'sess_1' });
    await new Promise((r) => setTimeout(r, 50));
    const auditDir = path.join(home, 'audit');
    const file = fs.readdirSync(auditDir)[0]!;
    const entry = JSON.parse(fs.readFileSync(path.join(auditDir, file), 'utf8'));
    expect(entry).toMatchObject({ tool: 'get_screen', source: 'mcp', ok: true });
  });

  it('records redline ids when a confirmed redline tool fails', async () => {
    const { ext, brain, home } = await boot('confirm');
    ext.onApprovalRequest = (req) => ext.replyApproval(req.requestId, true);
    ext.onToolCall = (call) => ext.replyToolError(call.callId, 'terminal not ready');
    await expect(
      brain.executeTool('mcp', 'send_command', { sessionId: 'sess_1', command: 'reboot' })
    ).rejects.toThrow(/terminal not ready/);
    await new Promise((r) => setTimeout(r, 50));
    const auditDir = path.join(home, 'audit');
    const entries = fs.readdirSync(auditDir).map(
      (file) =>
        JSON.parse(fs.readFileSync(path.join(auditDir, file), 'utf8')) as {
          error?: string;
          redlineIds?: string[];
        }
    );
    const entry = entries.find((item) => item.error?.includes('terminal not ready'));
    expect(entry?.redlineIds).toContain('shutdown-host');
  });

  it('asks the user for approval in confirm mode and honors consent', async () => {
    const { ext, brain } = await boot('confirm');
    ext.onApprovalRequest = (req) => ext.replyApproval(req.requestId, true);
    ext.onToolCall = (call) =>
      ext.replyTool(call.callId, {
        status: 'completed',
        exitCode: 0,
        cursor: 1,
        text: '',
        hasMore: false,
      });
    const result = (await brain.executeTool('mcp', 'send_command', {
      sessionId: 'sess_1',
      command: 'uptime',
    })) as { status: string };
    expect(result.status).toBe('completed');
    const approval = await ext.wait('approval_request');
    expect(approval.payload.summary).toContain('uptime');
  });

  it('denies the tool call when the user rejects it in confirm mode', async () => {
    const { ext, brain } = await boot('confirm');
    ext.onApprovalRequest = (req) => ext.replyApproval(req.requestId, false);
    await expect(
      brain.executeTool('mcp', 'send_command', { sessionId: 'sess_1', command: 'rm -rf /tmp/x' })
    ).rejects.toThrow(/Blocked by approval policy/);
  });

  it('blocks mutating tools in readonly mode while allowing reads', async () => {
    const { ext, brain } = await boot('readonly');
    ext.onToolCall = (call) => ext.replyTool(call.callId, { screen: 'ok', truncated: false });
    await expect(
      brain.executeTool('mcp', 'send_command', { sessionId: 'sess_1', command: 'ls' })
    ).rejects.toThrow(/readonly/);
    const result = (await brain.executeTool('mcp', 'get_screen', { sessionId: 'sess_1' })) as {
      screen: string;
    };
    expect(result.screen).toBe('ok');
  });

  it('rejects connections with a bad token', async () => {
    const home = makeHome('auto');
    const daemon = await startDaemon({ configHome: home });
    cleanups.push(async () => daemon.close());
    const bad = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
    const error = await new Promise<string>((resolve) => {
      bad.on('open', () =>
        bad.send(
          JSON.stringify(
            makeEnvelope('hello', {
              token: 'wrong-token-aaaaaaaaaa',
              role: 'brain',
              name: 'x',
              version: '0',
            })
          )
        )
      );
      bad.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'error') resolve(msg.payload.message);
      });
    });
    expect(error).toMatch(/invalid token/);
    bad.close();
  });

  it('does not leak session details through the unauthenticated /health endpoint', async () => {
    const { daemon, ext } = await boot('auto');
    ext.sendSessions([session]);
    await new Promise((r) => setTimeout(r, 50));
    const res = await fetch(`http://127.0.0.1:${daemon.port}/health`);
    const text = await res.text();
    expect(text).not.toContain('bastion.example.com');
    expect(text).not.toContain('"url"');
    expect(JSON.parse(text).sessionCount).toBe(1);
  });

  it('pairs a browser extension with the local daemon without a pasted token', async () => {
    const { daemon } = await boot('auto');
    const headers = {
      origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
      'x-bastion-pilot-pair': '1',
    };
    const res = await fetch(`http://127.0.0.1:${daemon.port}/pair`, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(headers.origin);
    expect(await res.json()).toMatchObject({ token: TOKEN });
  });

  it('pairs even when the extension service worker sends no Origin header', async () => {
    const { daemon } = await boot('auto');
    const res = await fetch(`http://127.0.0.1:${daemon.port}/pair`, {
      headers: { 'x-bastion-pilot-pair': '1' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ token: TOKEN });
  });

  it('refuses pairing from web pages and without the pairing header', async () => {
    const { daemon } = await boot('auto');
    const url = `http://127.0.0.1:${daemon.port}/pair`;
    const pairHeader = { 'x-bastion-pilot-pair': '1' };
    const web = await fetch(url, { headers: { origin: 'https://evil.example' } });
    expect(web.status).toBe(403);
    const noHeader = await fetch(url);
    expect(noHeader.status).toBe(403);
    const webWithHeader = await fetch(url, {
      headers: { ...pairHeader, origin: 'https://evil.example' },
    });
    expect(webWithHeader.status).toBe(403);
    const preflight = await fetch(url, {
      method: 'OPTIONS',
      headers: { ...pairHeader, origin: 'https://evil.example' },
    });
    expect(preflight.status).toBe(403);
    const post = await fetch(url, { method: 'POST', headers: pairHeader });
    expect(post.status).toBe(403);
  });

  it('reconnects after a daemon restart and keeps serving tool calls', async () => {
    const home = makeHome('auto');
    const port = 30_000 + Math.floor(Math.random() * 20_000);
    const daemon = await startDaemon({ configHome: home, port });
    const url = `ws://127.0.0.1:${port}`;
    const ext = new FakeExtension(url);
    await ext.welcome;
    const brain = new HubClient(
      { url, token: TOKEN, name: 'reconnect-brain', version: '0' },
      logger()
    );
    await brain.connect();

    // Restart the daemon on the same port; the brain must recover on its own.
    await daemon.close();
    await new Promise((r) => setTimeout(r, 300));
    const daemon2 = await startDaemon({ configHome: home, port });
    cleanups.push(async () => {
      brain.close();
      ext.close();
      await daemon2.close();
    });
    const ext2 = new FakeExtension(url);
    await ext2.welcome;
    ext2.sendSessions([session]);
    ext2.onToolCall = (call) => ext2.replyTool(call.callId, { sessions: [session] });

    const deadline = Date.now() + 20_000;
    let served = false;
    while (Date.now() < deadline && !served) {
      try {
        await brain.executeTool('mcp', 'list_sessions', {});
        served = true;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    expect(served).toBe(true);
  }, 30_000);

});
