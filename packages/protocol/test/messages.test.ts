import { describe, expect, it } from 'vitest';
import { makeEnvelope, parseClientMessage, parseDaemonMessage } from '../src/messages.js';
import { TOOL_NAMES, isToolAllowedInMode, toolSchema, toolsForMode } from '../src/tools.js';

describe('messages', () => {
  it('round-trips a hello message', () => {
    const env = makeEnvelope('hello', {
      token: 't',
      role: 'extension',
      name: 'BastionPilot',
      version: '0.1.0',
    });
    const parsed = parseClientMessage(JSON.parse(JSON.stringify(env)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.message.type === 'hello') {
      expect(parsed.message.payload.role).toBe('extension');
    } else {
      expect.unreachable('should have parsed as hello');
    }
  });

  it('rejects unknown client message types', () => {
    const env = makeEnvelope('bogus', {});
    const parsed = parseClientMessage(JSON.parse(JSON.stringify(env)));
    expect(parsed.ok).toBe(false);
  });

  it('rejects malformed tool_result payloads', () => {
    const env = makeEnvelope('tool_result', { callId: 42 });
    const parsed = parseClientMessage(JSON.parse(JSON.stringify(env)));
    expect(parsed.ok).toBe(false);
  });

  it('round-trips daemon tool_call', () => {
    const env = makeEnvelope('tool_call', {
      callId: 'c1',
      source: 'mcp',
      tool: 'send_command',
      params: { sessionId: 's1', command: 'ls' },
    });
    const parsed = parseDaemonMessage(JSON.parse(JSON.stringify(env)));
    expect(parsed.ok).toBe(true);
  });

  it('preserves local-agent request correlation metadata', () => {
    const env = makeEnvelope('shared_context_append', {
      role: 'assistant',
      content: 'done',
      targetAgentId: 'codex-1',
      requestId: 'req-1',
    });
    const parsed = parseClientMessage(JSON.parse(JSON.stringify(env)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.message.type === 'shared_context_append') {
      expect(parsed.message.payload.requestId).toBe('req-1');
    }
  });

  it('rejects removed built-in chat and provider client messages', () => {
    for (const type of [
      'provider_models_get',
      'provider_configs_get',
      'provider_configs_update',
      'chat_new',
      'chat_message',
      'chat_abort',
    ]) {
      const env = makeEnvelope(type, {});
      expect(parseClientMessage(JSON.parse(JSON.stringify(env))).ok).toBe(false);
    }
  });

  it('round-trips agentMode in hello and rejects invalid modes', () => {
    for (const agentMode of ['approval', 'manual'] as const) {
      const parsed = parseClientMessage(
        makeEnvelope('hello', { token: 't', role: 'extension', name: 'ext', agentMode })
      );
      expect(parsed.ok).toBe(true);
      if (parsed.ok && parsed.message.type === 'hello') {
        expect(parsed.message.payload.agentMode).toBe(agentMode);
      }
    }
    expect(
      parseClientMessage(
        makeEnvelope('hello', { token: 't', role: 'extension', name: 'ext', agentMode: 'bogus' })
      ).ok
    ).toBe(false);
  });

  it('round-trips agent_mode_changed and welcome agentMode', () => {
    for (const mode of ['approval', 'manual'] as const) {
      const changed = parseDaemonMessage(makeEnvelope('agent_mode_changed', { mode }));
      expect(changed.ok).toBe(true);
      if (changed.ok && changed.message.type === 'agent_mode_changed') {
        expect(changed.message.payload.mode).toBe(mode);
      }

      const welcome = parseDaemonMessage(
        makeEnvelope('welcome', { daemonVersion: '0.1.1', sessions: [], agentMode: mode })
      );
      expect(welcome.ok).toBe(true);
      if (welcome.ok && welcome.message.type === 'welcome') {
        expect(welcome.message.payload.agentMode).toBe(mode);
      }
    }
    expect(parseDaemonMessage(makeEnvelope('agent_mode_changed', { mode: 'bogus' })).ok).toBe(false);
  });

  it('round-trips an approval request with a redline warning', () => {
    const env = makeEnvelope('approval_request', {
      requestId: 'req-1',
      source: 'mcp',
      tool: 'send_command',
      summary: 'command: reboot',
      purpose: '重启或关闭主机',
      redline: {
        title: '违反红线，需二次确认',
        details: ['禁止关机重启：会中断业务，必须在指定窗口确认。'],
      },
      expiresAt: Date.now() + 1000,
    });
    const parsed = parseDaemonMessage(JSON.parse(JSON.stringify(env)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.message.type === 'approval_request') {
      expect(parsed.message.payload.redline?.title).toBe('违反红线，需二次确认');
      expect(parsed.message.payload.redline?.details[0]).toContain('禁止关机重启');
      expect(parsed.message.payload.purpose).toBe('重启或关闭主机');
    }
  });

  it('round-trips the extension llmPurpose setting in hello', () => {
    const env = makeEnvelope('hello', {
      token: '12345678',
      role: 'extension',
      llmPurpose: true,
    });
    const parsed = parseClientMessage(env);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.message.type === 'hello') {
      expect(parsed.message.payload.llmPurpose).toBe(true);
    }
  });

  it('keeps LLM-supplied purpose on mutating tool schemas', () => {
    expect(
      toolSchema('send_command').safeParse({
        sessionId: 's',
        command: 'ls',
        purpose: '查看目录',
      }).data
    ).toHaveProperty('purpose', '查看目录');
    expect(
      toolSchema('send_key').safeParse({
        sessionId: 's',
        key: 'ctrl+c',
        purpose: '中止命令',
      }).data
    ).toHaveProperty('purpose', '中止命令');
    expect(
      toolSchema('send_command').safeParse({
        sessionId: 's',
        command: 'ls',
        purpose: 'x'.repeat(161),
      }).success
    ).toBe(false);
  });

  it('validates every tool schema accepts a minimal call and rejects garbage', () => {
    for (const name of TOOL_NAMES) {
      const schema = toolSchema(name);
      expect(schema.safeParse({}).success).toBe(
        name === 'list_sessions' || name === 'get_shared_context' || name === 'get_config'
      );
    }
    expect(toolSchema('send_command').safeParse({ sessionId: 's', command: 'ls' }).success).toBe(
      true
    );
    expect(toolSchema('send_command').safeParse({ sessionId: 's' }).success).toBe(false);
    expect(toolSchema('send_key').safeParse({ sessionId: 's', key: 'ctrl+space' }).success).toBe(
      false
    );
  });

  it('drops the internal marker so clients cannot bypass the human-typing wait', () => {
    const parsed = toolSchema('send_command').parse({
      sessionId: 's',
      command: 'ls',
      internal: true,
    });
    expect(parsed).not.toHaveProperty('internal');
  });

  it('validates suggest_command params and result shapes', () => {
    expect(
      toolSchema('suggest_command').safeParse({
        sessionId: 's',
        command: 'df -h',
        note: '查看磁盘空间',
        timeoutMs: 120_000,
      }).success
    ).toBe(true);
    expect(toolSchema('suggest_command').safeParse({ sessionId: 's' }).success).toBe(false);
    expect(
      toolSchema('suggest_command').safeParse({ sessionId: 's', command: 'ls\nid' }).success
    ).toBe(false);
    expect(
      toolSchema('suggest_command').safeParse({ sessionId: 's', command: 'ls', timeoutMs: 100 })
        .success
    ).toBe(false);
  });

  it('partitions tools cleanly between approval mode and manual mode', () => {
    const approvalTools = toolsForMode('approval');
    const manualTools = toolsForMode('manual');
    expect(approvalTools).toContain('send_command');
    expect(approvalTools).toContain('send_key');
    expect(approvalTools).toContain('upload_file');
    expect(approvalTools).toContain('download_file');
    expect(approvalTools).toContain('get_config');
    expect(approvalTools).not.toContain('suggest_command');
    expect(manualTools).toContain('suggest_command');
    expect(manualTools).toContain('get_config');
    for (const writeTool of ['send_command', 'send_key', 'upload_file', 'download_file'] as const) {
      expect(manualTools).not.toContain(writeTool);
      expect(isToolAllowedInMode(writeTool, 'manual')).toBe(false);
    }
    // Every registered tool is reachable in at least one mode; get_config works in both.
    for (const name of TOOL_NAMES) {
      expect(
        isToolAllowedInMode(name, 'approval') || isToolAllowedInMode(name, 'manual')
      ).toBe(true);
    }
    expect(toolSchema('get_config').safeParse({}).success).toBe(true);
  });
});
