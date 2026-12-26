import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ANHENG_MINGYU_PROFILE } from '../src/profiles.js';
import { TerminalSession } from '../src/content/session.js';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function readStatic(path: string): string {
  return fs.readFileSync(new URL(`../static/${path}`, import.meta.url), 'utf8');
}

function readSource(path: string): string {
  return fs.readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
}

/** One Guacamole instruction: `<len>.<opcode>,<len>.<arg>;`. */
function guac(opcode: string, arg: string): string {
  return `${opcode.length}.${opcode},${arg.length}.${arg};`;
}

function guacTes(text: string): string {
  return guac('tes', Buffer.from(text, 'utf8').toString('base64'));
}

/** "中文\n" encoded as GB18030. */
function guacGb18030(): string {
  return guac('tes', Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]).toString('base64'));
}

function parseTes(frame: string): string {
  const match = /^\d+\.tes,\d+\.([^;]+);$/.exec(frame);
  if (!match) throw new Error(`not a tes frame: ${frame}`);
  return Buffer.from(match[1]!, 'base64').toString('utf8');
}

function makeMingyuSession() {
  const writes: string[] = [];
  const session = new TerminalSession(
    'ws_mingyu',
    ANHENG_MINGYU_PROFILE,
    (data) => writes.push(typeof data === 'string' ? data : decoder.decode(data as ArrayBuffer)),
    'https://mingyu.example.com/terminal',
    'mingyu',
    {
      bracketedPaste: ANHENG_MINGYU_PROFILE.io?.bracketedPaste,
      cleanOutput: ANHENG_MINGYU_PROFILE.io?.cleanOutput,
    }
  );
  return {
    session,
    writes,
    feed: (text: string) => session.feed(encoder.encode(text).buffer),
  };
}

describe('Mingyu smoke', () => {
  it('assembles a Guacamole instruction split across frames', () => {
    const h = makeMingyuSession();
    const frame = guacTes('中文输出\r\n');
    h.feed(frame.slice(0, 9));
    h.feed(frame.slice(9));
    expect(h.session.readText(0, 10_000).text).toContain('中文输出');
  });

  it('auto-detects GB18030 terminal output', () => {
    const h = makeMingyuSession();
    h.feed(guacGb18030());
    expect(h.session.readText(0, 10_000).text).toContain('中文');
  });

  it('executes a command through the Guacamole framer and cleans its output', async () => {
    const h = makeMingyuSession();
    const promise = h.session.executeCommand('ls -la', { waitMs: 4_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const written = parseTes(h.writes[0] ?? '');
    expect(written).toContain('ls -la');
    const nonce = /__BP_([0-9a-f]{8})_\$\?__/.exec(written)?.[1];
    expect(nonce).toBeTruthy();

    h.feed(
      guacTes(['ls -la', 'total 8', 'file1.txt', `__BP_${nonce}_0__`, 'prompt$ ', ''].join('\r\n'))
    );

    const result = await promise;
    expect(result.status).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain('file1.txt');
    expect(result.text).not.toContain('__BP_');
    expect(result.text).not.toContain('ls -la');
  });
});

describe('extension removal smoke', () => {
  it('keeps the options page free of remote AI provider configuration', () => {
    const html = readStatic('options.html');
    expect(html).not.toMatch(/AI 服务商|provider-list|add-provider-btn|save-providers-btn/);
    expect(html).toContain('本地服务');
    expect(html).toContain('堡垒机站点');
    expect(html).toContain('审批与审计');
    expect(html).toContain('本地 Agent 与会话');

    const source = readSource('options/main.ts');
    expect(source).not.toMatch(/provider_(configs|models)_(get|update)/);
    expect(source).not.toContain('apiKey');
  });

  it('selects agent mode via a dropdown and hides approval-only sections in manual mode', () => {
    const html = readStatic('options.html');
    expect(html).toMatch(
      /<select id="agent-mode">[\s\S]*value="approval"[\s\S]*value="manual"[\s\S]*<\/select>/
    );
    expect(html).not.toContain('id="agent-mode-approval"');
    expect(html).not.toContain('id="agent-mode-manual"');
    expect(html).toContain('id="terminal-behavior-section"');
    expect(html).toContain('id="approval-settings-section"');
    expect(html.indexOf('id="agent-mode-section"')).toBeLessThan(
      html.indexOf('id="terminal-behavior-section"')
    );
    expect(html.indexOf('id="terminal-behavior-section"')).toBeLessThan(
      html.indexOf('id="approval-settings-section"')
    );

    const options = readSource('options/main.ts');
    expect(options).toContain("getElementById('agent-mode')");
    expect(options).toContain("terminalBehaviorSection.classList.toggle('hidden'");
    expect(options).toContain("approvalSettingsSection.classList.toggle('hidden'");
  });

  it('exposes the hidden-sentinel switch on the options page', () => {
    const html = readStatic('options.html');
    expect(html).toContain('id="hidden-sentinel"');
    expect(html).toContain('命令完成标记不脏屏');

    const source = readSource('options/main.ts');
    expect(source).toMatch(/hiddenSentinel/);
    expect(source).toMatch(/chrome\.storage\.sync\s*\.set/);

    const controller = readSource('content/controller.ts');
    expect(controller).toContain('setHiddenSentinel');
    expect(controller).toMatch(/hiddenSentinel:\s*this\.settings\?\.hiddenSentinel === true/);
  });

  it('exposes the human-typing switch on the options page', () => {
    const html = readStatic('options.html');
    expect(html).toContain('id="human-typing"');
    expect(html).toContain('id="human-typing-delay"');
    expect(html).toContain('简短命令和延迟输入');
    expect(html).toMatch(/id="human-typing-delay"[^>]*disabled/);

    const source = readSource('options/main.ts');
    expect(source).toContain('humanTypingDelayInput.disabled = !humanTypingInput.checked');
    expect(source).toMatch(/humanTypingDelayMs/);
    expect(source).toMatch(/MIN_HUMAN_TYPING_DELAY_S/);

    const controller = readSource('content/controller.ts');
    expect(controller).toContain('setHumanTyping');
  });

  it('shows a countdown for the human-typing wait in panel and terminal page', () => {
    const panel = readStatic('sidepanel.html');
    expect(panel).toContain('id="pacing"');

    const panelSource = readSource('sidepanel/main.ts');
    expect(panelSource).toContain('renderPacing');
    expect(panelSource).toMatch(/msg\.kind === 'pacing'/);

    const controller = readSource('content/controller.ts');
    expect(controller).toContain('renderPacing');
    expect(controller).toContain('forwardPacing');
    expect(controller).toMatch(/pacing:\s*params\.internal !== true/);

    const worker = readSource('background/service-worker.ts');
    expect(worker).toMatch(/kind === 'pacing'/);
  });

  it('offers a skip button for the human-typing countdown in the side panel', () => {
    const html = readStatic('sidepanel.html');
    expect(html).toContain('id="pacing-skip"');

    const panel = readSource('sidepanel/main.ts');
    expect(panel).toContain('pacingSkipBtn');
    expect(panel).toContain("kind: 'skip-pacing'");

    const worker = readSource('background/service-worker.ts');
    expect(worker).toContain("case 'skip-pacing'");

    const controller = readSource('content/controller.ts');
    expect(controller).toContain("kind === 'skip-pacing'");

    const session = readSource('content/session.ts');
    expect(session).toContain('skipPacing()');
    expect(session).toContain('pacingWake');
  });

  it('shows the command purpose on approval cards and system notifications', () => {
    const panel = readSource('sidepanel/main.ts');
    expect(panel).toMatch(/purpose\?: string/);
    expect(panel).toContain("div.querySelector('.purpose')");
    expect(panel).toContain('`功能：${approval.purpose}`');

    const css = readStatic('sidepanel.css');
    expect(css).toContain('.approval .purpose');

    const worker = readSource('background/service-worker.ts');
    expect(worker).toMatch(/purpose:\s*msg\.payload\.purpose/);
    expect(worker).toContain('`功能：${req.purpose}`');

    const messages = fs.readFileSync(
      new URL('../../protocol/src/messages.ts', import.meta.url),
      'utf8'
    );
    expect(messages).toMatch(/purpose:\s*z\.string\(\)\.optional\(\)/);
  });

  it('enforces the two-connector limit for AI commands when human-typing is on', () => {
    const html = readStatic('options.html');
    expect(html).toContain('最多允许 2 个连接符');

    const worker = readSource('background/service-worker.ts');
    expect(worker).toMatch(/humanTyping:\s*settings\.humanTyping === true/);

    const daemon = fs.readFileSync(
      new URL('../../bridge/src/daemon.ts', import.meta.url),
      'utf8'
    );
    expect(daemon).toContain('countCommandConnectors');
    expect(daemon).toContain('HUMAN_TYPING_MAX_CONNECTORS');
    expect(daemon).toMatch(/humanTyping:\s*msg\.payload\.humanTyping === true/);
  });

  it('offers an opt-in toggle for LLM-provided command purposes', () => {
    const html = readStatic('options.html');
    expect(html).toContain('id="llm-purpose"');
    expect(html).toContain('使用 LLM 提供的命令说明');
    expect(html).toContain('默认关闭');

    const options = readSource('options/main.ts');
    expect(options).toContain("getElementById('llm-purpose')");
    expect(options).toMatch(/llmPurpose:\s*false/);

    const worker = readSource('background/service-worker.ts');
    expect(worker).toMatch(/llmPurpose:\s*settings\.llmPurpose === true/);

    const daemon = fs.readFileSync(
      new URL('../../bridge/src/daemon.ts', import.meta.url),
      'utf8'
    );
    expect(daemon).toMatch(/llmPurpose:\s*msg\.payload\.llmPurpose === true/);
    expect(daemon).toContain('() => state.extension?.llmPurpose === true');
  });

  it('auto-pairs the token from the local daemon', () => {
    const html = readStatic('options.html');
    expect(html).toContain('id="pair-btn"');
    expect(html).toContain('自动配对');

    const options = readSource('options/main.ts');
    expect(options).toContain('pairUrlFromDaemonUrl');
    expect(options).toContain('x-bastion-pilot-pair');

    const pairing = readSource('pairing.ts');
    expect(pairing).toContain("url.pathname = '/pair'");

    const daemon = fs.readFileSync(
      new URL('../../bridge/src/daemon.ts', import.meta.url),
      'utf8'
    );
    expect(daemon).toContain("url === '/pair'");
    expect(daemon).toContain('x-bastion-pilot-pair');
  });

  it('keeps the side panel approval-only with no chat controls', () => {
    const html = readStatic('sidepanel.html');
    expect(html).not.toMatch(
      /id="(input|send-btn|abort-btn|chat-mode|agent-select|new-chat)"|<textarea/
    );
    expect(html).toContain('id="approvals"');
    expect(html).not.toContain('id="approval-history"');
    expect(html).toContain('id="activity"');
    expect(html).toContain('id="mode-status"');
    expect(html).toContain('id="agent-mode-bar"');
    expect(html).toContain('id="agent-mode-badge"');
    expect(html).toContain('id="panel-foot"');
    expect(html).toContain('id="empty-mode-desc-text"');
    expect(html).toContain('panel-footer');

    const panelSource = readSource('sidepanel/main.ts');
    expect(panelSource).toContain('chrome.storage.onChanged.addListener');
    expect(panelSource).toContain("renderAgentMode(next?.agentMode)");
    expect(panelSource).toContain('renderFooterStatus();');
    expect(panelSource).toContain('命令由你手工执行，工具调用仍会写入审计日志');
    expect(panelSource).toContain('工具操作会经过审批并写入审计日志');
    expect(panelSource).toContain('只在终端页给出建议命令、由你手工敲入');
    expect(panelSource).toContain('在命令执行前显示审批卡片');
    expect(panelSource).toContain("!initialModeLoaded || currentAgentMode === 'manual'");
    expect(panelSource).toContain('renderApprovals(lastState?.approvals ?? []);');

    // Static markup is painted before chrome.storage resolves: keep it free of approval-only words.
    const staticText = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
    expect(staticText).not.toMatch(/审批|批准/);
  });

  it('keeps approvals and live shared context while dropping panel chat and history', () => {
    const source = readSource('background/service-worker.ts');
    expect(source).not.toMatch(/daemon\.send\(\s*['"]chat_(new|message|abort)['"]/);
    expect(source).not.toMatch(/case ['"]agent-message['"]/);
    expect(source).toMatch(/daemon\.send\(\s*['"]approval_response['"]/);
    expect(source).not.toMatch(/case ['"]get-shared-context['"]/);
    expect(source).not.toContain("case 'approval_history'");

    // The panel is session-only: it renders live shared-context events and
    // never replays history, so closing it clears the transcript.
    const panel = readSource('sidepanel/main.ts');
    expect(panel).toContain("case 'shared_context_event'");
    expect(panel).not.toContain('get-shared-context');
    expect(panel).not.toContain('shared_context_replay');
  });
});
