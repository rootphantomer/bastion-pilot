import { z } from 'zod';
import { RedlineWarningSchema } from './redlines.js';
import { AgentModeSchema } from './tools.js';

/**
 * Wire protocol v1 between BastionPilot daemons and their clients
 * (browser extension, MCP server process, external brain clients).
 *
 * Every frame is a JSON envelope: { v, id, type, ts, payload }.
 */

export const ENVELOPE_VERSION = 1 as const;

const EnvelopeShape = {
  v: z.literal(1),
  id: z.string(),
  ts: z.number(),
  type: z.string(),
  payload: z.unknown(),
};

export const Envelope = z.object(EnvelopeShape);
export type Envelope = z.infer<typeof Envelope>;

/* ------------------------------------------------------------------ */
/* Payloads                                                            */
/* ------------------------------------------------------------------ */

export const HelloPayload = z.object({
  token: z.string(),
  role: z.enum(['extension', 'brain']),
  name: z.string().default('unknown'),
  version: z.string().default('0'),
  /** Stable identity for a local-agent process/conversation. */
  agentId: z.string().min(1).optional(),
  conversationId: z.string().min(1).optional(),
  label: z.string().min(1).max(120).optional(),
  /** Extension setting: human-typing pacing is enabled. */
  humanTyping: z.boolean().optional(),
  /** Extension setting: prefer an LLM-supplied approval purpose when available. */
  llmPurpose: z.boolean().optional(),
  /** Extension setting: agent execution mode selected in the options page. */
  agentMode: AgentModeSchema.optional(),
});

export const LocalAgentInfoSchema = z.object({
  agentId: z.string(),
  name: z.string(),
  label: z.string(),
  conversationId: z.string().optional(),
  connectedAt: z.number(),
  lastSeenAt: z.number(),
});
export type LocalAgentInfo = z.infer<typeof LocalAgentInfoSchema>;

export const SessionInfoLikeSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  url: z.string(),
  profileId: z.string(),
  state: z.enum(['active', 'idle']),
  createdAt: z.number(),
  lastActivityAt: z.number(),
});

/* ---------------- client -> daemon ---------------- */

export const ClientMessage = z.discriminatedUnion('type', [
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('hello'),
    payload: HelloPayload,
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('pong'),
    payload: z.object({}).passthrough(),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('tool_result'),
    payload: z.object({
      callId: z.string(),
      ok: z.boolean(),
      data: z.unknown().optional(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('sessions_update'),
    payload: z.object({ sessions: z.array(SessionInfoLikeSchema) }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('tool_call'),
    payload: z.object({
      callId: z.string(),
      source: z.enum(['mcp', 'agent', 'panel']),
      tool: z.string(),
      params: z.record(z.string(), z.unknown()),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('shared_context_append'),
    payload: z.object({
      role: z.enum(['user', 'assistant', 'tool', 'note']),
      content: z.string().min(1),
      chatId: z.string().optional(),
      targetAgentId: z.string().min(1).optional(),
      requestId: z.string().min(1).optional(),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('shared_context_get'),
    payload: z.object({
      limit: z.number().int().positive().max(100).optional(),
      targetAgentId: z.string().min(1).optional(),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('approval_response'),
    payload: z.object({ requestId: z.string(), approved: z.boolean() }),
  }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/* ---------------- daemon -> client ---------------- */

export const DaemonMessage = z.discriminatedUnion('type', [
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('welcome'),
    payload: z.object({
      daemonVersion: z.string(),
      sessions: z.array(SessionInfoLikeSchema),
      agentMode: AgentModeSchema.optional(),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('ping'),
    payload: z.object({}).passthrough(),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('tool_call'),
    payload: z.object({
      callId: z.string(),
      source: z.enum(['mcp', 'agent', 'panel']),
      tool: z.string(),
      params: z.record(z.string(), z.unknown()),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('tool_result'),
    payload: z.object({
      callId: z.string(),
      ok: z.boolean(),
      data: z.unknown().optional(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('shared_context_event'),
    payload: z.object({
      entry: z.object({
        id: z.string(),
        ts: z.string(),
        source: z.enum(['panel', 'mcp', 'agent']),
        role: z.enum(['user', 'assistant', 'tool', 'note']),
        content: z.string(),
        chatId: z.string().optional(),
        targetAgentId: z.string().optional(),
        requestId: z.string().optional(),
      }),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('shared_context_replay'),
    payload: z.object({
      entries: z.array(
        z.object({
          id: z.string(),
          ts: z.string(),
          source: z.enum(['panel', 'mcp', 'agent']),
          role: z.enum(['user', 'assistant', 'tool', 'note']),
          content: z.string(),
          chatId: z.string().optional(),
          targetAgentId: z.string().optional(),
          requestId: z.string().optional(),
        })
      ),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('agent_status'),
    payload: z.object({
      connected: z.boolean(),
      brainsConnected: z.number().int().nonnegative(),
      names: z.array(z.string()),
      agents: z.array(LocalAgentInfoSchema).default([]),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('approval_request'),
    payload: z.object({
      requestId: z.string(),
      source: z.enum(['mcp', 'agent', 'panel']),
      tool: z.string(),
      sessionId: z.string().optional(),
      summary: z.string(),
      /** Human-readable description of what the tool call does (deterministic, local). */
      purpose: z.string().optional(),
      redline: RedlineWarningSchema.optional(),
      expiresAt: z.number(),
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('agent_mode_changed'),
    payload: z.object({
      mode: AgentModeSchema,
    }),
  }),
  z.object({
    v: z.literal(1),
    id: z.string(),
    ts: z.number(),
    type: z.literal('error'),
    payload: z.object({ message: z.string() }),
  }),
]);
export type DaemonMessage = z.infer<typeof DaemonMessage>;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export function makeEnvelope(type: string, payload: unknown): Envelope {
  return {
    v: ENVELOPE_VERSION,
    id: crypto.randomUUID(),
    ts: Date.now(),
    type,
    payload,
  };
}

export function parseClientMessage(
  raw: unknown
): { ok: true; message: ClientMessage } | { ok: false; error: string } {
  const parsed = ClientMessage.safeParse(raw);
  return parsed.success
    ? { ok: true, message: parsed.data }
    : {
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      };
}

export function parseDaemonMessage(
  raw: unknown
): { ok: true; message: DaemonMessage } | { ok: false; error: string } {
  const parsed = DaemonMessage.safeParse(raw);
  return parsed.success
    ? { ok: true, message: parsed.data }
    : {
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      };
}
