import { z } from 'zod';
import type { SessionInfo } from './types.js';
import { REDLINE_TOOL_NOTE } from './redlines.js';

export const ToolName = {
  ListSessions: 'list_sessions',
  SendCommand: 'send_command',
  SuggestCommand: 'suggest_command',
  ReadOutput: 'read_output',
  WaitOutput: 'wait_output',
  SendKey: 'send_key',
  GetScreen: 'get_screen',
  UploadFile: 'upload_file',
  DownloadFile: 'download_file',
  GetSharedContext: 'get_shared_context',
  AppendSharedContext: 'append_shared_context',
  GetConfig: 'get_config',
} as const;
export type ToolName = (typeof ToolName)[keyof typeof ToolName];

export const TOOL_NAMES: ToolName[] = Object.values(ToolName);

/**
 * Agent execution mode chosen by the user in the extension Options page.
 * - approval (default): original behavior — send_command and other write tools run with approval;
 *   suggest_command is disabled.
 * - manual: the human types commands by hand — suggest_command plus read/shared-context tools are
 *   enabled, while send_command / send_key / upload_file / download_file are disabled.
 */
export type AgentMode = 'approval' | 'manual';
export const AGENT_MODES: readonly AgentMode[] = ['approval', 'manual'];
export const DEFAULT_AGENT_MODE: AgentMode = 'approval';
export const AgentModeSchema = z.enum(['approval', 'manual']);

const sessionId = z.string().min(1).describe('Terminal session id, as returned by list_sessions.');

/** Optional LLM-authored one-line explanation shown on approval cards when enabled. */
const approvalPurpose = z
  .string()
  .max(160)
  .optional()
  .describe(
    'Optional one-line Chinese explanation of what this action does, shown on the approval ' +
      'card when the user enables LLM-provided command descriptions. Never include secrets.'
  );

/* ------------------------------------------------------------------ */
/* Parameter schemas (used as MCP ZodRawShape and validated on both    */
/* sides of the bridge).                                               */
/* ------------------------------------------------------------------ */

export const ListSessionsParams = z.object({});

export const GetConfigParams = z.object({});

export const SendCommandParams = z.object({
  sessionId,
  command: z
    .string()
    .min(1)
    .max(20_000)
    .refine((value) => !/[\r\n]/.test(value), {
      message: 'command must be one line; chain steps with && or ;',
    })
    .refine((value) => !/```/.test(value), {
      message: 'command must not contain Markdown code fences',
    })
    .describe(
      'A single shell command to type and execute. One logical command per call — ' +
        'chain steps with `&&` or `;` instead of pasting many lines. No trailing newline. ' +
        'Do NOT start interactive full-screen programs (vim, top, less). If the command ' +
        'may read stdin (e.g. mysql, python REPL), redirect it: `cmd </dev/null`.'
    ),
  waitMs: z
    .number()
    .int()
    .min(500)
    .max(600_000)
    .optional()
    .describe(
      'How long to watch for completion, in milliseconds (default 10000). ' +
        'Use larger values for slow commands (builds, installs, big greps).'
    ),
  attachSentinel: z
    .boolean()
    .optional()
    .describe(
      'Append a completion sentinel after the command so BastionPilot can detect ' +
        'completion and the exit code (default true). The extension setting controls ' +
        'whether the marker is hidden from the terminal view. Set false only when typing ' +
        'into an interactive dialog (y/n confirmations, pager prompts).'
    ),
  purpose: approvalPurpose,
});

export const MIN_SUGGEST_COMMAND_TIMEOUT_MS = 5_000;
export const MAX_SUGGEST_COMMAND_TIMEOUT_MS = 600_000;
export const DEFAULT_SUGGEST_COMMAND_TIMEOUT_MS = 300_000;

export const SuggestCommandParams = z.object({
  sessionId,
  command: z
    .string()
    .min(1)
    .max(4_000)
    .refine((value) => !/[\r\n]/.test(value), {
      message: 'command must be one line; chain steps with && or ;',
    })
    .refine((value) => !/```/.test(value), {
      message: 'command must not contain Markdown code fences',
    })
    .describe(
      'One shell command for the HUMAN to type and run manually in the bastion terminal. ' +
        'Shown as a card in the BastionPilot side panel; never typed by BastionPilot.'
    ),
  note: z
    .string()
    .max(500)
    .optional()
    .describe(
      'Optional short Chinese explanation shown on the card: why this command, what output to expect, ' +
        'and impact/rollback context. Never put passwords, tokens or verification codes here.'
    ),
  timeoutMs: z
    .number()
    .int()
    .min(MIN_SUGGEST_COMMAND_TIMEOUT_MS)
    .max(MAX_SUGGEST_COMMAND_TIMEOUT_MS)
    .optional()
    .describe(
      'Optional per-call override for how long the manual card waits for the user to confirm ' +
        `completion (${MIN_SUGGEST_COMMAND_TIMEOUT_MS}–${MAX_SUGGEST_COMMAND_TIMEOUT_MS} ms). ` +
        'Omit to use the Options setting "手工模式等待超时" (default 300000 ms); the AI call and ' +
        'the side-panel countdown always share the same timeout.'
    ),
});

export const ReadOutputParams = z.object({
  sessionId,
  cursor: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Read output produced after this offset (take `cursor` from the previous ' +
        'read_output/send_command/wait_output result). Omit to read from the beginning ' +
        'of the retained scrollback.'
    ),
  maxChars: z
    .number()
    .int()
    .min(200)
    .max(200_000)
    .optional()
    .describe('Maximum characters to return (default 8000).'),
});

export const WaitOutputParams = z.object({
  sessionId,
  cursor: z.number().int().min(0).optional().describe('Only return output after this offset.'),
  timeoutMs: z
    .number()
    .int()
    .min(500)
    .max(600_000)
    .optional()
    .describe('Give up after this long (default 20000).'),
  quietMs: z
    .number()
    .int()
    .min(200)
    .max(60_000)
    .optional()
    .describe(
      'Consider the command finished when no new bytes arrive for this long (default 1000).'
    ),
});

export const SendKeyParams = z.object({
  sessionId,
  key: z
    .enum([
      'enter',
      'ctrl+c',
      'ctrl+d',
      'ctrl+z',
      'esc',
      'tab',
      'up',
      'down',
      'left',
      'right',
      'ctrl+l',
      'ctrl+u',
      'ctrl+a',
      'ctrl+e',
      'ctrl+k',
      'ctrl+w',
    ])
    .describe(
      "'ctrl+c' aborts the running command; 'enter' confirms a prompt; " +
        "'up'/'down' walk shell history; 'esc' cancels."
    ),
  purpose: approvalPurpose,
});

export const GetScreenParams = z.object({
  sessionId,
  maxLines: z
    .number()
    .int()
    .min(5)
    .max(200)
    .optional()
    .describe('Maximum number of lines to return (default 40).'),
});

export const UploadFileParams = z.object({
  sessionId,
  localPath: z
    .string()
    .min(1)
    .describe('Absolute path of the file on YOUR machine (where the daemon runs).'),
  remotePath: z.string().min(1).describe('Absolute destination path on the remote server.'),
  overwrite: z
    .boolean()
    .optional()
    .describe('Overwrite the remote file if it exists (default false — the call fails instead).'),
  purpose: approvalPurpose,
});

export const DownloadFileParams = z.object({
  sessionId,
  remotePath: z.string().min(1).describe('Absolute path of the file on the remote server.'),
  localPath: z
    .string()
    .optional()
    .describe(
      'Where to store the downloaded file on your machine. Defaults to ' +
        '~/.bastion-pilot/downloads/<basename>.'
    ),
  purpose: approvalPurpose,
});

export const GetSharedContextParams = z.object({
  limit: z.number().int().min(1).max(100).optional().describe('Maximum shared entries to return.'),
  targetAgentId: z
    .string()
    .min(1)
    .optional()
    .describe('Only return messages addressed to this local-agent conversation.'),
});

export const AppendSharedContextParams = z.object({
  role: z.enum(['user', 'assistant', 'tool', 'note']),
  content: z.string().min(1).max(20_000),
  targetAgentId: z.string().min(1).optional(),
  /** Correlate an assistant response with a panel request. */
  requestId: z
    .string()
    .min(1)
    .optional()
    .describe('Echo the requestId from the panel message when replying to that request.'),
});

/* ------------------------------------------------------------------ */
/* Result schemas (what the extension returns for each tool).          */
/* ------------------------------------------------------------------ */

export const SessionInfoSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  url: z.string(),
  profileId: z.string(),
  state: z.enum(['active', 'idle']),
  createdAt: z.number(),
  lastActivityAt: z.number(),
}) satisfies z.ZodType<SessionInfo>;

export const ListSessionsResult = z.object({
  sessions: z.array(SessionInfoSchema),
});

export const GetConfigResult = z.object({
  mode: AgentModeSchema.describe('Active agent mode chosen in the BastionPilot extension options page.'),
  approval: z.object({
    mode: z.enum(['auto', 'confirm', 'readonly']),
    requireUserApproval: z.boolean(),
  }),
  tools: z.array(z.string()).describe('Tool names callable in the current agent mode.'),
});

export const SendCommandResult = z.object({
  status: z
    .enum(['completed', 'quiet', 'timeout'])
    .describe(
      'completed = sentinel seen (exitCode is authoritative); ' +
        'quiet = no new output for a while (maybe still running); ' +
        'timeout = wait window elapsed while output kept flowing.'
    ),
  exitCode: z
    .number()
    .nullable()
    .describe('Exit code of the command when status is "completed", else null.'),
  cursor: z.number(),
  text: z.string().describe('Output produced so far (rendered, escape sequences stripped).'),
  hasMore: z.boolean(),
});

export const SuggestCommandResult = z.object({
  status: z
    .enum(['confirmed', 'cancelled', 'timeout'])
    .describe(
      'confirmed = user clicked "已执行完，喂给 AI" after running it; ' +
        'cancelled = user clicked "结束引导" (stop suggesting commands and ask the user); ' +
        'timeout = user did not confirm within timeoutMs (text may be incomplete).'
    ),
  nextCursor: z.number(),
  text: z
    .string()
    .describe(
      'Terminal text rendered after the suggestion was shown (includes echoed command and prompts; ' +
        'no sentinel is attached, so exitCode is unknown. Password input has no echo and is not included).'
    ),
  hasMore: z.boolean(),
});

export const ReadOutputResult = z.object({
  text: z.string(),
  nextCursor: z.number(),
  hasMore: z.boolean(),
  dropped: z
    .boolean()
    .describe('True if output older than the retention window was dropped; re-run the command.'),
});

export const WaitOutputResult = z.object({
  status: z.enum(['quiet', 'output', 'timeout']),
  text: z.string(),
  nextCursor: z.number(),
  hasMore: z.boolean(),
});

export const SendKeyResult = z.object({ ok: z.boolean() });

export const GetScreenResult = z.object({
  screen: z.string(),
  truncated: z.boolean(),
});

export const UploadFileResult = z.object({
  remotePath: z.string(),
  bytes: z.number(),
});

export const DownloadFileResult = z.object({
  localPath: z.string(),
  bytes: z.number(),
});

/* ------------------------------------------------------------------ */
/* Tool descriptors — the agent-facing contract.                       */
/* ------------------------------------------------------------------ */

export interface ToolDescriptor {
  name: ToolName;
  title: string;
  description: string;
  shape: z.ZodRawShape;
}

const AUDIT_WARNING =
  " Commands run on a real server under the user's account and are fully " +
  'audit-logged by the bastion host. Never attempt to disable, evade or tamper with auditing.';

export const TOOLS: ToolDescriptor[] = [
  {
    name: ToolName.ListSessions,
    title: 'List bastion terminal sessions',
    description:
      'List the bastion web-terminal sessions currently hooked by the BastionPilot browser ' +
      'extension (one session per terminal tab). Always call this first and pick the right ' +
      'sessionId for the host you mean to work on.',
    shape: ListSessionsParams.shape,
  },
  {
    name: ToolName.SendCommand,
    title: 'Run a command in a bastion terminal',
    description:
      'Type a shell command into a bastion terminal session and press Enter. BastionPilot ' +
      'watches the output and returns as soon as the command finishes (status "completed", ' +
      'with its exit code), goes quiet, or the wait elapses. `text` holds the output so far; ' +
      'pass `cursor` to read_output/wait_output to get more.' +
      AUDIT_WARNING +
      ' ' +
      REDLINE_TOOL_NOTE +
      ' Never run EDR-triggering probes (/dev/tcp, openssl s_client, nc/nmap, custom sockets, ' +
      'password guessing), destructive deletes/formats, shutdown/reboot, bulk kills, firewall ' +
      'resets, or curl|bash. Ask the human for passwords or verification codes.',
    shape: SendCommandParams.shape,
  },
  {
    name: ToolName.SuggestCommand,
    title: 'Suggest a command for the user to type manually',
    description:
      'Manual mode only (disabled in approval mode — check get_config if unsure). ' +
      'Show ONE suggested command as a card in the BastionPilot side panel ' +
      'and wait for the HUMAN to type and execute it themselves. BastionPilot never writes to the ' +
      'terminal socket or DOM, so this needs NO approval prompt (the side panel must stay open to show the card). ' +
      'It resolves after the user clicks "已执行完，喂给 AI" on the card and returns the terminal output ' +
      'captured since the card appeared. Loop by calling suggest_command once per step: analyze `text`, ' +
      'then send the next single command. Never auto-repeat cards after "timeout"; if status is "cancelled", ' +
      'stop suggesting and ask the user. Manual commands have no sentinel/exitCode (suggest `echo $?` when ' +
      'exit status matters). Let the human type passwords/sudo credentials themselves — never include ' +
      'secrets in command or note. Commands hitting ops redlines are REJECTED and never shown on a card: ' +
      'do not suggest EDR-triggering probes (/dev/tcp, openssl s_client, nc/nmap), destructive deletes, ' +
      'shutdown/reboot, security-agent stops or curl|bash; choose non-redline alternatives.' +
      AUDIT_WARNING,
    shape: SuggestCommandParams.shape,
  },
  {
    name: ToolName.ReadOutput,
    title: 'Read terminal output',
    description:
      'Read terminal output of a session produced after `cursor` (from a previous ' +
      'read_output / send_command / wait_output result). Returns up to maxChars characters ' +
      'and the new cursor. Use while a command is still producing output.',
    shape: ReadOutputParams.shape,
  },
  {
    name: ToolName.WaitOutput,
    title: 'Wait for terminal output',
    description:
      'Wait for a session to produce more output and return it. Resolves when output goes ' +
      'quiet for quietMs (a good completion signal for commands started without a sentinel, ' +
      'e.g. after send_key) or when timeoutMs elapses. Use to keep collecting output of a ' +
      'long-running command instead of polling read_output in a tight loop.',
    shape: WaitOutputParams.shape,
  },
  {
    name: ToolName.SendKey,
    title: 'Send a special key press',
    description:
      "Send a special key press to a terminal session: 'ctrl+c' to abort the running command, " +
      "'enter' to confirm, 'esc' to cancel, 'up'/'down' for history. Use ctrl+c to stop a " +
      'runaway command. Never use this to answer a password/sudo prompt — refuse sensitive ' +
      'interactive input and ask the human to type it themselves.' +
      AUDIT_WARNING +
      ' ' +
      REDLINE_TOOL_NOTE,
    shape: SendKeyParams.shape,
  },
  {
    name: ToolName.GetScreen,
    title: 'Snapshot the visible screen',
    description:
      'Get a text snapshot of what is currently visible on the terminal (like a screenshot ' +
      'in text form). Best when the terminal is on an alternate screen (vim, top, interactive ' +
      'menus) or when you need to see the current prompt state.',
    shape: GetScreenParams.shape,
  },
  {
    name: ToolName.UploadFile,
    title: 'Upload a local file to the remote server',
    description:
      'Upload a file from your machine to the remote server through the terminal (base64 over ' +
      'the PTY — no SFTP required). Fails if the remote file exists unless overwrite=true. ' +
      'Works for files up to ~64 MB; larger transfers are refused.' +
      AUDIT_WARNING +
      ' ' +
      REDLINE_TOOL_NOTE +
      ' Use absolute paths, confirm the target and prepare a backup before overwrite; never ' +
      'upload credentials or customer data that is not required for the task.',
    shape: UploadFileParams.shape,
  },
  {
    name: ToolName.DownloadFile,
    title: 'Download a remote file to your machine',
    description:
      'Download a file from the remote server to your machine through the terminal (base64 ' +
      'over the PTY) and store it locally, returning the local path. Works for files up to ' +
      '~64 MB; for bigger files use streaming commands (tar/gzip + split) instead.' +
      AUDIT_WARNING +
      ' ' +
      REDLINE_TOOL_NOTE +
      ' Never download passwords, keys, .env or other sensitive files unless explicitly ' +
      'required; keep customer data local and redact reports.',
    shape: DownloadFileParams.shape,
  },
  {
    name: ToolName.GetSharedContext,
    title: 'Read shared BastionPilot conversation context',
    description:
      'Read recent conversation notes shared between the BastionPilot side panel and local MCP agents. ' +
      'Use this at the start of a related task so the panel and local agent can continue the same work. ' +
      'This is context only; terminal state must still be checked with list_sessions and a live command.',
    shape: GetSharedContextParams.shape,
  },
  {
    name: ToolName.AppendSharedContext,
    title: 'Share a message with BastionPilot',
    description:
      'Append a concise user/assistant/tool note to the shared BastionPilot conversation so the side panel can see it. ' +
      'Use for the task plan, findings and final summary, not secrets or unverified current server state.',
    shape: AppendSharedContextParams.shape,
  },
  {
    name: ToolName.GetConfig,
    title: 'Read active agent mode and available tools',
    description:
      'Read the BastionPilot agent mode ("approval" or "manual") selected in the extension Options page, ' +
      'the local approval policy summary, and the exact list of tool names callable in the current mode. ' +
      'Available in BOTH modes and works without any terminal tab. Call this when a session starts, ' +
      'when the user says they switched modes, or before choosing between send_command and suggest_command.',
    shape: GetConfigParams.shape,
  },
];

const SHARED_MODE_TOOLS: ReadonlySet<ToolName> = new Set([
  ToolName.ListSessions,
  ToolName.ReadOutput,
  ToolName.WaitOutput,
  ToolName.GetScreen,
  ToolName.GetSharedContext,
  ToolName.AppendSharedContext,
  ToolName.GetConfig,
]);

const APPROVAL_ONLY_TOOLS: ReadonlySet<ToolName> = new Set([
  ToolName.SendCommand,
  ToolName.SendKey,
  ToolName.UploadFile,
  ToolName.DownloadFile,
]);

/** Whether `tool` may be invoked while the extension reports `mode`. */
export function isToolAllowedInMode(tool: ToolName, mode: AgentMode): boolean {
  if (SHARED_MODE_TOOLS.has(tool)) return true;
  return mode === 'manual'
    ? tool === ToolName.SuggestCommand
    : APPROVAL_ONLY_TOOLS.has(tool);
}

/** Tools exposed (and permitted) in `mode`, in TOOLS order. */
export function toolsForMode(mode: AgentMode): ToolName[] {
  return TOOLS.filter((t) => isToolAllowedInMode(t.name, mode)).map((t) => t.name);
}

export const TOOL_MAP: ReadonlyMap<ToolName, ToolDescriptor> = new Map(
  TOOLS.map((t) => [t.name, t])
);

export function toolSchema(name: ToolName): z.ZodObject<z.ZodRawShape> {
  const desc = TOOL_MAP.get(name);
  if (!desc) throw new Error(`unknown tool: ${name}`);
  return z.object(desc.shape);
}
