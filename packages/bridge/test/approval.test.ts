import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalEngine, summarizeToolCall } from '../src/approval.js';

function engine(
  mode: 'auto' | 'confirm' | 'readonly',
  gate:
    | ((req: {
        summary: string;
        purpose?: string;
        redline?: { title: string; details: string[] };
      }) => Promise<boolean>)
    | null = null,
  allowlist: string[] = [],
  useLlmPurpose = false
) {
  return new ApprovalEngine(
    {
      mode,
      requireUserApproval: mode === 'confirm',
      confirmTimeoutMs: 200,
      readonlyAllowlist: allowlist,
    },
    gate
      ? async (req) =>
          gate({
            summary: req.summary,
            purpose: req.purpose,
            ...(req.redline ? { redline: req.redline } : {}),
          }).then(
            (approved) => {
              gateCalls.push(req.summary);
              return approved;
            }
          )
      : null,
    () => useLlmPurpose
  );
}
let gateCalls: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ApprovalEngine', () => {
  it('always allows read-only tools in every mode', async () => {
    for (const mode of ['auto', 'confirm', 'readonly'] as const) {
      const e = engine(mode, null);
      expect((await e.check('mcp', 'read_output', {})).approved).toBe(true);
      expect((await e.check('mcp', 'list_sessions', {})).approved).toBe(true);
    }
  });

  it('allows non-redline suggest_command in strict confirm mode without asking the gate', async () => {
    gateCalls = [];
    const e = engine('confirm', async () => {
      throw new Error('gate must not be called for suggest_command');
    });
    const d = await e.check('mcp', 'suggest_command', {
      sessionId: 's',
      command: 'ls -la /var/log',
    });
    expect(d.approved).toBe(true);
    expect(gateCalls).toHaveLength(0);
  });

  it('rejects redline suggest_command without asking the gate or showing a card', async () => {
    gateCalls = [];
    const e = engine('confirm', async () => {
      throw new Error('gate must not be called for redline suggestions');
    });
    for (const command of [
      'reboot',
      'rm -rf /tmp/data',
      'bash -c "cat < /dev/null > /dev/tcp/10.0.0.1/443"',
    ]) {
      const d = await e.check('mcp', 'suggest_command', { sessionId: 's', command });
      expect(d.approved).toBe(false);
      expect(d.redlineIds?.length ?? 0).toBeGreaterThan(0);
      expect(d.reason).toContain('redline');
    }
    expect(gateCalls).toHaveLength(0);
  });

  it('auto mode allows non-redline mutating tools without asking', async () => {
    const e = engine('auto');
    const d = await e.check('agent', 'send_command', { sessionId: 's', command: 'echo hi' });
    expect(d.approved).toBe(true);
  });

  it('redlines force a secondary confirmation even in auto mode', async () => {
    gateCalls = [];
    const e = engine('auto', async () => true);
    const d = await e.check('mcp', 'send_command', { sessionId: 's', command: 'reboot' });
    expect(d.approved).toBe(true);
    expect(d.reason).toContain('redline secondary confirmation');
    expect(d.redlineIds).toContain('shutdown-host');
    expect(gateCalls).toHaveLength(1);
  });

  it('a readonly allowlist cannot bypass a redline', async () => {
    const e = engine('readonly', null, ['^reboot']);
    const d = await e.check('mcp', 'send_command', { sessionId: 's', command: 'reboot' });
    expect(d.approved).toBe(false);
    expect(d.reason).toContain('no panel is connected');
    expect(d.redlineIds).toContain('shutdown-host');
  });

  it('history replay keys need confirmation even in auto mode', async () => {
    gateCalls = [];
    const e = engine('auto', async () => true);
    const d = await e.check('mcp', 'send_key', { sessionId: 's', key: 'enter' });
    expect(d.approved).toBe(true);
    expect(d.redlineIds).toContain('history-replay');
    expect(gateCalls).toHaveLength(1);
  });

  it('approval cards receive the redline warning payload', async () => {
    let captured: { summary: string; redline?: { title: string; details: string[] } } | undefined;
    const e = engine('confirm', async (req) => {
      captured = req;
      return true;
    });
    await e.check('mcp', 'send_command', {
      sessionId: 's',
      command: 'bash -c "exec 3<>/dev/tcp/10.0.0.1/443"',
    });
    expect(captured?.redline?.title).toBe('违反红线，需二次确认');
    expect(captured?.redline?.details[0]).toContain('禁止裸 TCP 探测');
  });

  it('confirm mode asks the user gate and honors the answer', async () => {
    gateCalls = [];
    const allow = engine('confirm', async () => true);
    const d1 = await allow.check('mcp', 'send_command', { sessionId: 's', command: 'ls /tmp' });
    expect(d1.approved).toBe(true);
    expect(gateCalls[0]).toContain('ls /tmp');

    const deny = engine('confirm', async () => false);
    const d2 = await deny.check('mcp', 'send_command', { sessionId: 's', command: 'rm -rf /' });
    expect(d2.approved).toBe(false);
  });

  it('confirm mode denies when no gate is available', async () => {
    const e = engine('confirm', null);
    const d = await e.check('mcp', 'send_key', { sessionId: 's', key: 'enter' });
    expect(d.approved).toBe(false);
  });

  it('confirm mode times out to deny', async () => {
    const e = engine('confirm', () => new Promise<boolean>(() => {}));
    const d = await e.check('mcp', 'send_command', { sessionId: 's', command: 'sleep 999' });
    expect(d.approved).toBe(false);
  });

  it('readonly mode blocks mutating tools unless allowlisted', async () => {
    const e = engine('readonly', null, ['^git status', '^df']);
    expect(
      (await e.check('mcp', 'send_command', { sessionId: 's', command: 'git status' })).approved
    ).toBe(true);
    expect(
      (await e.check('mcp', 'send_command', { sessionId: 's', command: 'git push --force' }))
        .approved
    ).toBe(false);
    expect(
      (await e.check('mcp', 'send_command', { sessionId: 's', command: 'df -h' })).approved
    ).toBe(true);
    expect((await e.check('mcp', 'send_key', { sessionId: 's', key: 'enter' })).approved).toBe(
      false
    );
  });

  it('treats an invalid allowlist regex as non-matching', async () => {
    const e = engine('readonly', null, ['[unclosed']);
    expect(
      (await e.check('mcp', 'send_command', { sessionId: 's', command: 'anything' })).approved
    ).toBe(false);
  });

  it('clears the approval timer when the gate answers first', async () => {
    vi.useFakeTimers();
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const e = engine('confirm', async () => true);
    const d = await e.check('mcp', 'send_command', { sessionId: 's', command: 'echo hi' });
    expect(d.approved).toBe(true);
    expect(clear).toHaveBeenCalled();
  });

  it('passes the deterministic command purpose to the approval gate', async () => {
    let received: string | undefined;
    const e = engine('confirm', async (req) => {
      received = req.purpose;
      return true;
    });
    await e.check('mcp', 'send_command', {
      sessionId: 's',
      command: 'systemctl reload nginx',
      purpose: '重载网关配置',
    });
    expect(received).toBe('平滑重载服务 nginx');
  });

  it('uses a sanitized LLM purpose when opted in and falls back when empty', async () => {
    let received: string | undefined;
    const e = engine(
      'confirm',
      async (req) => {
        received = req.purpose;
        return true;
      },
      [],
      true
    );
    await e.check('mcp', 'send_command', {
      sessionId: 's',
      command: 'systemctl reload nginx',
      purpose: '  重载网关\n配置  ',
    });
    expect(received).toBe('重载网关 配置');
    await e.check('mcp', 'send_command', {
      sessionId: 's',
      command: 'systemctl reload nginx',
      purpose: '   ',
    });
    expect(received).toBe('平滑重载服务 nginx');
  });

  it('summarizes tool calls for humans', () => {
    expect(summarizeToolCall('send_command', { command: 'ls -la' })).toBe('command: ls -la');
    expect(summarizeToolCall('send_key', { key: 'ctrl+c' })).toBe('key press: ctrl+c');
    expect(summarizeToolCall('get_screen', {})).toBe('tool get_screen');
  });
});
