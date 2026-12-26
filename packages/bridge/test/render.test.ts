import { describe, expect, it } from 'vitest';
import { renderToolResult } from '../src/render.js';

describe('renderToolResult', () => {
  it('renders session lists with ids and hints', () => {
    const text = renderToolResult('list_sessions', {
      sessions: [
        {
          sessionId: 's1',
          title: 'web-01',
          url: 'https://bastion.example/terminal',
          profileId: 'generic-xterm',
          state: 'active',
          createdAt: 1,
          lastActivityAt: 2,
        },
      ],
    });
    expect(text).toContain('[s1]');
    expect(text).toContain('web-01');
  });

  it('guides the agent when no sessions exist', () => {
    const text = renderToolResult('list_sessions', { sessions: [] });
    expect(text).toContain('No bastion terminal sessions');
  });

  it('renders send_command results with status and exit code', () => {
    const text = renderToolResult('send_command', {
      status: 'completed',
      exitCode: 2,
      cursor: 12,
      text: 'ls: no such file',
      hasMore: false,
    });
    expect(text).toContain('exit code 2');
    expect(text).toContain('ls: no such file');
  });

  it('renders wait_output quiet status', () => {
    const text = renderToolResult('wait_output', {
      status: 'quiet',
      text: 'done',
      nextCursor: 5,
      hasMore: false,
    });
    expect(text).toContain('likely finished');
  });

  it('renders get_config with the active mode, approval policy and next-step guidance', () => {
    const approval = renderToolResult('get_config', {
      mode: 'approval',
      approval: { mode: 'confirm', requireUserApproval: true },
      tools: ['list_sessions', 'send_command'],
    });
    expect(approval).toContain('agent mode: approval (审批模式)');
    expect(approval).toContain('requireUserApproval=true');
    expect(approval).toContain('suggest_command is only available in manual mode');

    const manual = renderToolResult('get_config', {
      mode: 'manual',
      approval: { mode: 'confirm', requireUserApproval: true },
      tools: ['list_sessions', 'suggest_command'],
    });
    expect(manual).toContain('agent mode: manual (手工模式)');
    expect(manual).toContain('suggest_command');
    expect(manual).toContain('Approval-mode write tools');
  });

  it('renders suggest_command confirmed, timeout and cancelled statuses', () => {
    const confirmed = renderToolResult('suggest_command', {
      status: 'confirmed',
      text: 'user@host:~# df -h\r\n/dev/sda1 20G',
      nextCursor: 30,
      hasMore: false,
    });
    expect(confirmed).toContain('status: confirmed');
    expect(confirmed).toContain('/dev/sda1 20G');

    const timeout = renderToolResult('suggest_command', {
      status: 'timeout',
      text: 'still running',
      nextCursor: 10,
      hasMore: false,
    });
    expect(timeout).toContain('status: timeout');
    expect(timeout).toContain('still running');

    const cancelled = renderToolResult('suggest_command', {
      status: 'cancelled',
      text: '',
      nextCursor: 5,
      hasMore: false,
    });
    expect(cancelled).toContain('status: cancelled');
    expect(cancelled).toContain('Do NOT suggest');
  });

  it('falls back to JSON dump for unknown payloads', () => {
    const text = renderToolResult('send_key', { weird: true });
    expect(text).toContain('weird');
  });
});
