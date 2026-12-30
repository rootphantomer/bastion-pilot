import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_MODE, toolsForMode, type AgentMode } from '@bastion-pilot/protocol';
import {
  bearerToken,
  buildMcpInstructions,
  createMcpServer,
  fetchAgentModeAtConnect,
} from '../src/mcpServer.js';
import type { HubClient } from '../src/hubClient.js';
import type { Logger } from '../src/logger.js';

const quietLog = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

describe('MCP HTTP Bearer gate', () => {
  it('parses long credentials without regex backtracking', () => {
    const token = 'a'.repeat(4096);
    expect(bearerToken(`Bearer ${token}`)).toBe(token);
    expect(bearerToken(`bearer\t${' '.repeat(4096)}${token}`)).toBe(token);
  });

  it('rejects malformed headers', () => {
    expect(bearerToken('')).toBeUndefined();
    expect(bearerToken('Bearer')).toBeUndefined();
    expect(bearerToken('Bearer    ')).toBeUndefined();
    expect(bearerToken('Basic abc')).toBeUndefined();
  });
});

describe('MCP mode-scoped server', () => {
  async function connectClient(mode: AgentMode) {
    const calls: Array<{ tool: string; params: unknown }> = [];
    const listeners = new Set<(next: AgentMode) => void>();
    const hub = {
      agentMode: mode,
      onAgentModeChange(listener: (next: AgentMode) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      executeTool: async (_source: string, tool: string, params: unknown) => {
        calls.push({ tool, params });
        if (tool === 'list_sessions') return { sessions: [] };
        if (tool === 'suggest_command') return { status: 'confirmed', text: 'ok' };
        throw new Error(`unexpected tool ${tool}`);
      },
    } as unknown as HubClient;

    const server = createMcpServer(hub, mode);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return {
      client,
      calls,
      emitMode: (next: AgentMode) => {
        hub.agentMode = next;
        for (const listener of listeners) listener(next);
      },
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  it('registers approval tools and mode-neutral instructions in approval mode', async () => {
    const { client, calls, close } = await connectClient('approval');
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([...toolsForMode('approval')].sort());
      expect(names).toContain('send_command');
      expect(names).not.toContain('suggest_command');

      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('call get_config to read the live mode');
      expect(instructions).toContain('notifications/tools/list_changed');
      expect(instructions).toContain('suggest_command');

      const res = (await client.callTool({
        name: 'list_sessions',
        arguments: {},
      })) as { content: Array<{ type: string; text?: string }> };
      expect(res.content[0]?.text).toContain('No bastion terminal sessions');
      expect(calls).toEqual([{ tool: 'list_sessions', params: {} }]);
    } finally {
      await close();
    }
  });

  it('registers manual tools and the manual loop instructions in manual mode', async () => {
    const { client, close } = await connectClient('manual');
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([...toolsForMode('manual')].sort());
      expect(names).toContain('suggest_command');
      expect(names).not.toContain('send_command');
      expect(names).not.toContain('send_key');
      expect(names).not.toContain('upload_file');
      expect(names).not.toContain('download_file');

      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('Manual mode (手工模式) workflow');
      expect(instructions).toContain('"confirmed"');
      expect(instructions).toContain('"cancelled"');
    } finally {
      await close();
    }
  });

  it('describes both mode workflows in the static instructions', () => {
    const text = buildMcpInstructions();
    expect(text).toContain('Approval mode (审批模式) workflow');
    expect(text).toContain('Manual mode (手工模式) workflow');
    expect(text).toContain('get_config');
  });

  it('toggles the exposed tool list live on mode changes without reconnecting', async () => {
    const { client, emitMode, close } = await connectClient('approval');
    try {
      let changed = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        changed++;
      });

      emitMode('manual');
      await expect.poll(async () => changed).toBeGreaterThan(0);
      await expect.poll(async () => (await client.listTools()).tools.map((t) => t.name).sort()).toEqual(
        [...toolsForMode('manual')].sort()
      );
      const res = (await client.callTool({
        name: 'suggest_command',
        arguments: { sessionId: 's1', command: 'ls' },
      })) as { content: Array<{ type: string; text?: string }> };
      expect(res.content[0]?.text).toContain('confirmed');

      emitMode('approval');
      await expect.poll(async () => (await client.listTools()).tools.map((t) => t.name).sort()).toEqual(
        [...toolsForMode('approval')].sort()
      );
    } finally {
      await close();
    }
  });

  it('reads the mode from get_config when the MCP session connects', async () => {
    for (const mode of ['approval', 'manual'] as const) {
      const seen: string[] = [];
      const hub = {
        executeTool: async (_source: string, tool: string) => {
          seen.push(tool);
          return {
            mode,
            approval: { mode: 'confirm', requireUserApproval: true },
            tools: toolsForMode(mode),
          };
        },
      } as unknown as HubClient;
      expect(await fetchAgentModeAtConnect(hub, quietLog)).toBe(mode);
      expect(seen).toEqual(['get_config']);
    }
  });

  it('falls back to approval mode when get_config fails or returns garbage', async () => {
    const failing = {
      executeTool: async () => {
        throw new Error('old daemon does not know get_config');
      },
    } as unknown as HubClient;
    expect(await fetchAgentModeAtConnect(failing, quietLog)).toBe(DEFAULT_AGENT_MODE);

    const garbage = {
      executeTool: async () => ({ mode: 'not-a-mode' }),
    } as unknown as HubClient;
    expect(await fetchAgentModeAtConnect(garbage, quietLog)).toBe(DEFAULT_AGENT_MODE);
  });
});
