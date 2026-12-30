import {
  DEFAULT_SUGGEST_COMMAND_TIMEOUT_MS,
  TextRingBuffer,
  TerminalTextRenderer,
  extractExitCode,
  newSentinelNonce,
  sentinelCommandFor,
  stripTrailingNewlines,
  wrapCommandWithSentinel,
  type SessionInfo,
} from '@bastion-pilot/protocol';
import { createFramer, type Framer } from './framer.js';
import { domTypeText, keySequence } from './keys.js';
import type { SiteProfile } from '../profiles.js';
import type { PacingEvent } from '../pacing.js';

const SCAN_TAIL_CHARS = 8192;
const TICK_MS = 50;
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

export interface ExecuteOptions {
  waitMs?: number;
  quietMs?: number;
  attachSentinel?: boolean;
  /** Apply the human-typing wait (default true). Internal calls disable it. */
  pacing?: boolean;
}

export interface SessionOptions {
  /**
   * Bracketed-paste mode for command typing: null (default) probes the shell
   * once on the first sentinel-attached command; true/false force it. Plain
   * typing is always used for interactive keystrokes.
   */
  bracketedPaste?: boolean | null;
  /**
   * Keep the completion sentinel off the visible terminal view (default false).
   * Enabling this uses the invisible marker; otherwise the legacy visible
   * `echo __BP_..._$?__` form is used.
   */
  hiddenSentinel?: boolean;
  /** Strip shell echo, prompts and sentinel markers from command results. */
  cleanOutput?: boolean;
  /** Fixed wait before every user command is typed (including the first). */
  humanTyping?: boolean;
  humanTypingDelayMs?: number;
  /** Called while commands queue and wait, for the countdown UI. */
  onPacing?: (event: PacingEvent) => void;
}

export interface CommandResult {
  status: 'completed' | 'quiet' | 'timeout';
  exitCode: number | null;
  cursor: number;
  text: string;
  hasMore: boolean;
}

export interface WaitOutputResult {
  status: 'quiet' | 'timeout';
  nextCursor: number;
  text: string;
  hasMore: boolean;
}

export interface ManualCommandResult {
  status: 'confirmed' | 'cancelled' | 'timeout';
  nextCursor: number;
  text: string;
  hasMore: boolean;
}

export interface ManualCommandHooks {
  onStart?: () => void;
  onSettle?: () => void;
}

interface SentinelWaiter {
  nonce: string;
  regex: RegExp;
  done: boolean;
  resolve: () => void;
}

/**
 * One hooked terminal: decodes downstream frames, renders them, keeps a
 * cursor-addressed buffer and implements the command-execution semantics the
 * bridge exposes as tools. Pure logic — no chrome.* dependencies.
 */
export class TerminalSession {
  readonly sessionId: string;
  readonly createdAt = Date.now();
  lastActivityAt = Date.now();
  info: SessionInfo;

  private readonly framer: Framer;
  private readonly renderer = new TerminalTextRenderer();
  private readonly ring = new TextRingBuffer(200_000);
  private readonly decoder = new TextDecoder('utf-8');
  private readonly waiters: SentinelWaiter[] = [];
  /** Recent undigested PTY text; hidden sentinels are erased from the screen,
   * so they are only ever findable here. */
  private rawTail = '';
  private lastDataAt = 0;
  private bracketedPaste: boolean | null;
  private hiddenSentinel: boolean;
  private readonly cleanOutput: boolean;
  private humanTypingDelayMs = 0;
  private readonly onPacing?: (event: PacingEvent) => void;
  /** Wake the in-flight countdown early; null when nothing is waiting. */
  private pacingWake: (() => void) | null = null;
  /** Commands execute one at a time, in the order they were requested. */
  private queueTail: Promise<void> = Promise.resolve();
  private queuedCount = 0;
  /** Manual suggestions also run one card at a time, in FIFO order. */
  private manualQueueTail: Promise<void> = Promise.resolve();
  private manualPending: {
    settle: (status: ManualCommandResult['status']) => void;
  } | null = null;

  constructor(
    readonly socketId: string,
    readonly profile: SiteProfile,
    private readonly write: (data: string | ArrayBuffer) => void,
    public readonly url: string,
    public readonly title: string,
    opts: SessionOptions = {}
  ) {
    this.sessionId = newSessionId();
    this.framer = createFramer(profile.framer);
    this.bracketedPaste = opts.bracketedPaste ?? null;
    this.hiddenSentinel = opts.hiddenSentinel === true;
    this.cleanOutput = opts.cleanOutput === true;
    this.onPacing = opts.onPacing;
    this.setHumanTyping(opts.humanTyping === true, opts.humanTypingDelayMs ?? 30_000);
    this.info = {
      sessionId: this.sessionId,
      title,
      url,
      profileId: profile.id,
      state: 'active',
      createdAt: this.createdAt,
      lastActivityAt: this.createdAt,
    };
  }

  /** Absolute offset just past the newest committed output. */
  get endCursor(): number {
    return this.ring.endCursor;
  }

  /** Feed a downstream frame (already teed from the page WebSocket). */
  feed(data: string | ArrayBuffer) {
    const bytes = this.framer.decodeDown(data);
    let text: string;
    try {
      text = this.decoder.decode(bytes, { stream: true });
    } catch {
      return;
    }
    if (!text) return;
    this.lastDataAt = Date.now();
    this.append(text);
  }

  private append(text: string) {
    this.rawTail = (this.rawTail + text).slice(-SCAN_TAIL_CHARS);
    const completed = this.renderer.push(text);
    if (completed.length > 0) {
      const split = completed.split('\n');
      split.pop(); // push() always terminates completed lines with '\n'
      const lines = split
        .map((l) => l + '\n')
        .filter((l) => !(this.hiddenSentinel && SENTINEL_ECHO.test(l)));
      if (lines.length > 0) this.ring.writeLines(lines);
    }
    this.lastActivityAt = Date.now();
    this.checkWaiters();
  }

  private scanText(): string {
    return this.rawTail;
  }

  /** Toggle the invisible sentinel without recreating the session. */
  setHiddenSentinel(hidden: boolean) {
    this.hiddenSentinel = hidden;
  }

  /** Toggle fixed pre-command pacing without recreating the session. */
  setHumanTyping(enabled: boolean, delayMs: number) {
    this.humanTypingDelayMs = enabled === true ? Math.max(0, Math.floor(delayMs)) : 0;
  }

  private async paceCommandTyping(enabled: boolean): Promise<void> {
    const delay = this.humanTypingDelayMs;
    if (!enabled || delay <= 0) return;
    this.onPacing?.({
      status: 'waiting',
      sessionId: this.sessionId,
      endsAt: Date.now() + delay,
      totalMs: delay,
      queuedBehind: Math.max(0, this.queuedCount - 1),
    });
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        if (this.pacingWake === wake) this.pacingWake = null;
        resolve();
      };
      const timer = setTimeout(wake, delay);
      this.pacingWake = wake;
    });
  }

  /** Skip the current human-typing countdown so the command is typed now. */
  skipPacing(): boolean {
    const wake = this.pacingWake;
    if (!wake) return false;
    wake();
    return true;
  }

  private markTyping(enabled: boolean) {
    if (enabled && this.humanTypingDelayMs > 0) {
      this.onPacing?.({ status: 'typing', sessionId: this.sessionId });
    }
  }

  private checkWaiters() {
    const text = this.scanText();
    for (const waiter of this.waiters) {
      if (!waiter.done && waiter.regex.test(text)) {
        waiter.done = true;
        waiter.resolve();
      }
    }
  }

  readText(
    cursor: number,
    maxChars: number
  ): {
    text: string;
    nextCursor: number;
    hasMore: boolean;
    dropped: boolean;
  } {
    const result = this.ring.readFromCursor(cursor, maxChars);
    const pending = this.renderer.pending();
    return { ...result, text: result.text + pending };
  }

  /** Snapshot of the visible screen (fallback when no xterm instance is reachable). */
  screenLines(maxLines: number): { screen: string; truncated: boolean } {
    const committed = this.ring.tailLines(maxLines).map((l) => l.replace(/\n$/, ''));
    const pending = this.renderer.pending();
    if (pending) committed.push(pending);
    const total = this.ring.tailLines(10_000).length;
    return { screen: committed.join('\n'), truncated: total > maxLines };
  }

  /** Type raw text (or control sequences) into the terminal. */
  typeText(text: string): boolean {
    if (this.profile.inputMode === 'dom') {
      const ok = domTypeText(text);
      if (ok) {
        this.lastActivityAt = Date.now();
        return true;
      }
      // fall through to socket mode when the DOM textarea is unavailable
    }
    const frame = this.framer.encodeUp(text);
    try {
      this.write(frame);
    } catch {
      return false;
    }
    this.lastActivityAt = Date.now();
    return true;
  }

  sendKey(key: string): boolean {
    const sequence = keySequence(key);
    if (!sequence) return false;
    return this.typeText(sequence);
  }

  /**
   * Type a command and watch its execution:
   * - sentinel attached: resolve when the `__BP_<nonce>_<code>__` marker reaches
   *   the raw PTY stream (exit code included), when output goes quiet, or when
   *   the wait elapses. With the hidden-sentinel setting enabled the marker
   *   also erases its own line, so the view shows only the command the agent
   *   typed;
   * - no sentinel (interactive dialogs): resolve on quiet or timeout only.
   *
   * The first sentinel-attached command probes the shell for bracketed-paste
   * support; when supported, commands are typed inside paste markers so tabs
   * and multi-line payloads cannot be mangled by readline.
   *
   * With human typing enabled, every user command waits a fixed interval before
   * it is typed, including the first one, and the bracketed-paste probe happens
   * after that wait so the terminal stays quiet until typing begins. Internal
   * callers (file-transfer staging) pass `pacing: false` to skip the wait.
   */
  async executeCommand(command: string, opts: ExecuteOptions = {}): Promise<CommandResult> {
    const ahead = this.queuedCount;
    this.queuedCount++;
    const pacing = opts.pacing !== false;
    if (ahead > 0 && pacing && this.humanTypingDelayMs > 0) {
      this.onPacing?.({ status: 'queued', ahead });
    }
    const run = this.queueTail.then(() => this.runCommand(command, opts));
    this.queueTail = run.then(
      () => undefined,
      () => undefined
    );
    try {
      return await run;
    } finally {
      this.queuedCount--;
      if (this.queuedCount === 0 && this.humanTypingDelayMs > 0) {
        this.onPacing?.({ status: 'idle', sessionId: this.sessionId });
      }
    }
  }

  private async runCommand(command: string, opts: ExecuteOptions): Promise<CommandResult> {
    const waitMs = opts.waitMs ?? 10_000;
    const quietMs = opts.quietMs ?? 800;
    const attachSentinel = opts.attachSentinel !== false;
    const pacing = opts.pacing !== false;

    if (!attachSentinel) {
      await this.paceCommandTyping(pacing);
      const cursorBefore = this.ring.endCursor;
      const sentAt = Date.now();
      this.markTyping(pacing);
      this.typeText(`${command}\r`);
      const status = await this.waitQuietOrTimeout(sentAt, waitMs, quietMs);
      return this.buildResult(cursorBefore, status, null, command);
    }

    // Wait before the probe too: the probe types `true` into the terminal, and
    // nothing should appear there until the human-typing delay has elapsed.
    await this.paceCommandTyping(pacing);
    this.markTyping(pacing);

    if (this.bracketedPaste === null) {
      this.bracketedPaste = await this.probeBracketedPaste(Math.max(800, Math.min(waitMs, 3_000)));
    }

    const cursorBefore = this.ring.endCursor;
    const nonce = newSentinelNonce();
    const { waiter, done } = this.addWaiter(nonce);

    const sentAt = Date.now();
    if (this.bracketedPaste) {
      const cmd = stripTrailingNewlines(command);
      this.typeText(
        `${BRACKETED_PASTE_START}${cmd}${BRACKETED_PASTE_END}\n${sentinelCommandFor(
          nonce,
          this.hiddenSentinel
        )}\n`
      );
    } else {
      this.typeText(wrapCommandWithSentinel(command, nonce, this.hiddenSentinel));
    }

    const raced = await Promise.race([
      done.then(() => 'completed' as const),
      this.waitQuietOrTimeout(sentAt, waitMs, quietMs),
    ]);

    this.removeWaiter(waiter);
    if (raced === 'completed') {
      const exitCode = extractExitCode(this.scanText(), nonce);
      return this.buildResult(cursorBefore, 'completed', exitCode, command);
    }
    return this.buildResult(cursorBefore, raced, null, command);
  }

  /**
   * Wait for the human to run a suggested command manually and click
   * "已执行完，喂给 AI" on the side panel card. Never writes to the PTY and never
   * attaches a sentinel. Resolves on explicit confirm, cancel, or timeout.
   */
  async waitManualCommand(
    opts: { timeoutMs?: number } = {},
    hooks: ManualCommandHooks = {}
  ): Promise<ManualCommandResult> {
    const run = this.manualQueueTail.then(() => this.runManualCommand(opts, hooks));
    this.manualQueueTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** User clicked "已执行完，喂给 AI". Returns false when no card is pending. */
  confirmManualCommand(): boolean {
    if (!this.manualPending) return false;
    this.manualPending.settle('confirmed');
    return true;
  }

  /** User clicked "结束引导" (or the worker port dropped). */
  cancelManualCommand(): boolean {
    if (!this.manualPending) return false;
    this.manualPending.settle('cancelled');
    return true;
  }

  private async runManualCommand(
    opts: { timeoutMs?: number },
    hooks: ManualCommandHooks
  ): Promise<ManualCommandResult> {
    const timeoutMs = Math.max(50, Math.floor(opts.timeoutMs ?? DEFAULT_SUGGEST_COMMAND_TIMEOUT_MS));
    const cursorBefore = this.ring.endCursor;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const status = await new Promise<ManualCommandResult['status']>((resolve) => {
      let done = false;
      const settle = (s: ManualCommandResult['status']) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.manualPending = null;
        resolve(s);
      };
      this.manualPending = { settle };
      timer = setTimeout(() => settle('timeout'), timeoutMs);
      try {
        hooks.onStart?.();
      } catch {
        settle('cancelled');
      }
    });
    try {
      hooks.onSettle?.();
    } catch {
      /* overlay cleanup must never swallow the tool result */
    }
    if (status === 'cancelled') {
      return { status, nextCursor: cursorBefore, text: '', hasMore: false };
    }
    const result = this.readText(cursorBefore, 200_000);
    return {
      status,
      nextCursor: result.nextCursor,
      text: result.text,
      hasMore: result.hasMore,
    };
  }

  /**
   * Probe readline for bracketed-paste support: type `true` wrapped in paste
   * markers followed by a sentinel. Supported shells consume the markers and
   * exit 0; unsupported ones execute the markers as part of the command line
   * (non-zero exit). The result is cached for the session lifetime.
   */
  private async probeBracketedPaste(waitMs: number): Promise<boolean> {
    const nonce = newSentinelNonce();
    const { waiter, done } = this.addWaiter(nonce);
    const sentAt = Date.now();
    this.typeText(
      `${BRACKETED_PASTE_START}true${BRACKETED_PASTE_END}\n${sentinelCommandFor(
        nonce,
        this.hiddenSentinel
      )}\n`
    );
    const raced = await Promise.race([
      done.then(() => 'completed' as const),
      this.waitQuietOrTimeout(sentAt, waitMs, 500),
    ]);
    this.removeWaiter(waiter);
    return raced === 'completed' && extractExitCode(this.scanText(), nonce) === 0;
  }

  private addWaiter(nonce: string): { waiter: SentinelWaiter; done: Promise<void> } {
    const waiter: SentinelWaiter = {
      nonce,
      regex: new RegExp(`__BP_${nonce}_(\\d+)__`),
      done: false,
      resolve: () => {},
    };
    const done = new Promise<void>((resolve) => {
      waiter.resolve = resolve;
    });
    this.waiters.push(waiter);
    return { waiter, done };
  }

  /**
   * Wait for output newer than `cursor`; resolves when the stream goes quiet
   * (likely finished) or the timeout elapses while still producing output.
   */
  async waitOutput(cursor: number, timeoutMs = 20_000, quietMs = 1_000): Promise<WaitOutputResult> {
    const start = Date.now();
    const deadline = start + timeoutMs;
    const activityBaseline = this.lastDataAt;
    while (this.lastDataAt <= activityBaseline && Date.now() < deadline) {
      await sleep(TICK_MS);
    }
    if (this.lastDataAt <= activityBaseline) {
      return { status: 'timeout', nextCursor: cursor, text: '', hasMore: false };
    }
    const quietDeadline = Math.min(deadline, Date.now() + Math.max(quietMs, 200) + 5_000);
    while (Date.now() - this.lastDataAt < quietMs && Date.now() < quietDeadline) {
      await sleep(TICK_MS);
    }
    const stillFlowing = Date.now() - this.lastDataAt < quietMs && Date.now() >= deadline;
    const result = this.readText(cursor, 200_000);
    return {
      status: stillFlowing ? 'timeout' : 'quiet',
      nextCursor: result.nextCursor,
      text: result.text,
      hasMore: result.hasMore,
    };
  }

  private async waitQuietOrTimeout(
    sentAt: number,
    waitMs: number,
    quietMs: number
  ): Promise<'quiet' | 'timeout'> {
    const deadline = sentAt + waitMs;
    const baseline = sentAt - 1;
    while (Date.now() < deadline) {
      await sleep(TICK_MS);
      const sawData = this.lastDataAt > baseline;
      if (sawData && Date.now() - this.lastDataAt >= quietMs) return 'quiet';
    }
    return 'timeout';
  }

  private removeWaiter(waiter: SentinelWaiter) {
    const idx = this.waiters.indexOf(waiter);
    if (idx >= 0) this.waiters.splice(idx, 1);
  }

  private buildResult(
    cursorBefore: number,
    status: CommandResult['status'],
    exitCode: number | null,
    command?: string
  ): CommandResult {
    const result = this.readText(cursorBefore, 200_000);
    return {
      status,
      exitCode,
      cursor: result.nextCursor,
      text: this.cleanOutput ? cleanTerminalEcho(result.text, command) : result.text,
      hasMore: result.hasMore,
    };
  }
}

const SENTINEL_LINE = /__BP_[0-9a-f]{8}_/;
/**
 * Shell echo of the sentinel command line. In hidden mode the renderer drops
 * its escape sequences but keeps the nonce and the literal `%s` / `$?`, and
 * the line is never useful to a reader, so it stays out of the output buffer.
 */
const SENTINEL_ECHO = /__BP_[0-9a-f]{8}_(\$\?|%s)__/;
const PROMPT_ONLY = /^\s*(?:\[[^\]]+\]|[\w.-]+@[\w.:~/-]+)\s*[#$>]\s*$/;

/**
 * Remove the shell's own noise from a command result: the echoed command
 * (with or without its prompt), prompt-only lines, sentinel markers, and the
 * blank lines left at both ends. Only used for profiles that opt in.
 */
export function cleanTerminalEcho(text: string, command?: string): string {
  const cmd = (command ?? '').replace(/\r/g, '').trim();
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r/g, '');
    if (SENTINEL_LINE.test(line)) continue;
    if (!line.trim()) {
      out.push('');
      continue;
    }
    if (cmd && line.trim().endsWith(cmd)) {
      const prefix = line.slice(0, line.length - cmd.length);
      if (!prefix.trim() || /[#$>]\s*$/.test(prefix)) continue; // echoed command
    }
    if (PROMPT_ONLY.test(line)) continue;
    out.push(line);
  }
  while (out.length > 0 && out[0]!.trim() === '') out.shift();
  while (out.length > 0 && out[out.length - 1]!.trim() === '') out.pop();
  return out.join('\n');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function newSessionId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `sess_${suffix}`;
}
