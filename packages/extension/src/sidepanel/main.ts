/**
 * Side panel: approval and shared-context monitor. All state lives in the
 * daemon; this file renders approvals and read-only agent context over the
 * 'panel' port.
 *
 * The transcript is deliberately session-only: it is never persisted nor
 * replayed, so closing the panel clears the visible history. Shared context
 * stays on disk for MCP clients; reopen the panel to start from an empty feed.
 */

import { pacingText, type PacingEvent } from '../pacing.js';

const SETTINGS_KEY = 'settings';

interface ManualSuggestion {
  sessionId: string;
  command: string;
  note: string;
  timeoutMs: number;
  endsAt: number;
}

interface StateMessage {
  kind: 'state';
  connected: boolean;
  agentConnected: boolean;
  agentNames: string[];
  agents: Array<{
    agentId: string;
    name: string;
    label: string;
    conversationId?: string;
    connectedAt: number;
    lastSeenAt: number;
  }>;
  sessions: Array<{ sessionId: string; title: string; state: string; profileId: string }>;
  approvals: Array<{
    requestId: string;
    tool: string;
    summary: string;
    purpose?: string;
    sessionId?: string;
    redline?: { title: string; details: string[] };
  }>;
  manualSuggestion?: ManualSuggestion | null;
}

interface ChatEventMessage {
  kind: 'chat-event';
  message: {
    type: string;
    payload: Record<string, unknown>;
  };
}

interface PacingMessage {
  kind: 'pacing';
  state: PacingEvent;
}

type PortMessage = StateMessage | ChatEventMessage | PacingMessage;

const port = chrome.runtime.connect({ name: 'panel' });

const transcript = document.getElementById('transcript')!;
const statusDot = document.getElementById('status-dot')!;
const agentModeBar = document.getElementById('agent-mode-bar')!;
const agentModeBadge = document.getElementById('agent-mode-badge')!;
const agentModeNote = document.getElementById('agent-mode-note')!;
const emptyModeDescText = document.getElementById('empty-mode-desc-text')!;
const sessionSelect = document.getElementById('session-select') as HTMLSelectElement;
const modeStatus = document.getElementById('mode-status')!;
const approvalsEl = document.getElementById('approvals')!;
const manualGuideEl = document.getElementById('manual-guide')!;
const emptyHint = document.querySelector('.empty-hint');
const activityEl = document.getElementById('activity')!;
const activityText = document.getElementById('activity-text')!;
const panelFootEl = document.getElementById('panel-foot')!;
const pacingEl = document.getElementById('pacing')!;
const pacingTextEl = document.getElementById('pacing-text')!;
const pacingSkipBtn = document.getElementById('pacing-skip')!;

let agentConnected = false;
let currentAgentMode: 'approval' | 'manual' = 'approval';
let initialModeLoaded = false;
let lastState: StateMessage | null = null;
let selectedSessionId = '';
let manualTimer: ReturnType<typeof setInterval> | undefined;
let manualGuideKey = '';

function postToBackground(message: unknown) {
  try {
    port.postMessage(message);
  } catch {
    // The panel can outlive an MV3 service-worker restart; reopening it will
    // create a fresh port and the current daemon state is restored.
  }
}

function scrollBottom() {
  transcript.scrollTop = transcript.scrollHeight;
}

function setActivity(text: string, active = false) {
  activityText.textContent = text;
  activityEl.classList.toggle('active', active);
}

function removeEmptyHint() {
  emptyHint?.remove();
}

const shownErrors = new Set<string>();

function addErrorMessage(text: string) {
  if (shownErrors.has(text)) return;
  shownErrors.add(text);
  const div = document.createElement('div');
  div.className = 'msg error';
  div.textContent = text;
  transcript.appendChild(div);
  scrollBottom();
}

function translateDaemonError(message: string): string {
  if (/invalid token/i.test(message)) {
    return '配对令牌错误，请在设置中重新填写正确的配对令牌（运行 bastion-pilot init 获取）。';
  }
  return message;
}

function addSharedAgentMessage(role: string, text: string) {
  const div = document.createElement('div');
  div.className = role === 'user' ? 'msg user shared-agent' : 'msg assistant shared-agent';
  div.textContent = role === 'user' ? text : `本地 Agent · ${text}`;
  transcript.appendChild(div);
  scrollBottom();
}

let pacingTimer: ReturnType<typeof setInterval> | null = null;
let pacingHideTimer: ReturnType<typeof setTimeout> | null = null;
let pacingVisible = false;
let pacingSessionId = '';

function clearPacingTimers() {
  if (pacingTimer) clearInterval(pacingTimer);
  if (pacingHideTimer) clearTimeout(pacingHideTimer);
  pacingTimer = null;
  pacingHideTimer = null;
}

function hidePacing() {
  clearPacingTimers();
  pacingEl.classList.add('hidden');
  pacingSkipBtn.classList.add('hidden');
  pacingVisible = false;
  pacingSessionId = '';
}

/**
 * Mirror the countdown reported by the terminal tab. The tab owns the real
 * wait, so queued commands are shown in the order they will be consumed.
 */
function renderPacing(event: PacingEvent) {
  if (currentAgentMode === 'manual' || event.status === 'idle') {
    hidePacing();
    return;
  }
  if (event.status === 'queued' && pacingVisible) return;

  clearPacingTimers();
  pacingEl.classList.remove('hidden');
  pacingVisible = true;
  if (event.sessionId) pacingSessionId = event.sessionId;
  const paint = () => {
    const { text, done } = pacingText(event);
    pacingTextEl.textContent = text;
    pacingSkipBtn.classList.toggle('hidden', done || event.status !== 'waiting');
    if (!done) return;
    if (pacingTimer) clearInterval(pacingTimer);
    pacingTimer = null;
    pacingHideTimer = setTimeout(() => hidePacing(), 1_500);
  };
  paint();
  if (event.status === 'waiting') pacingTimer = setInterval(paint, 250);
}

function activeManualSuggestion(state: StateMessage | null): ManualSuggestion | null {
  const suggestion = state?.manualSuggestion;
  return currentAgentMode === 'manual' && suggestion && suggestion.endsAt > Date.now()
    ? suggestion
    : null;
}

function hideManualGuide() {
  clearInterval(manualTimer);
  manualTimer = undefined;
  manualGuideKey = '';
  manualGuideEl.textContent = '';
  manualGuideEl.classList.add('hidden');
}

function renderManualGuide(state: StateMessage | null) {
  const suggestion = activeManualSuggestion(state);
  if (!suggestion) {
    hideManualGuide();
    return;
  }
  const key = `${suggestion.sessionId}\0${suggestion.command}\0${suggestion.note}\0${suggestion.endsAt}`;
  if (key === manualGuideKey) return;
  hideManualGuide();
  manualGuideKey = key;

  manualGuideEl.innerHTML = `
    <div class="title"></div>
    <div class="note"></div>
    <code class="command"></code>
    <div class="actions">
      <button class="primary confirm" type="button">已执行完，喂给 AI</button>
      <button class="copy" type="button">复制命令</button>
      <button class="cancel" type="button">结束引导</button>
    </div>
    <div class="status"></div>`;
  (manualGuideEl.querySelector('.title') as HTMLElement).textContent = '请手工输入以下命令';
  const noteEl = manualGuideEl.querySelector('.note') as HTMLElement;
  if (suggestion.note.trim()) noteEl.textContent = suggestion.note;
  else noteEl.remove();
  const codeEl = manualGuideEl.querySelector('.command') as HTMLElement;
  codeEl.textContent = suggestion.command;

  const respond = (action: 'confirmed' | 'cancelled') => {
    postToBackground({
      kind: 'manual-response',
      sessionId: suggestion.sessionId,
      action,
    });
    hideManualGuide();
  };
  (manualGuideEl.querySelector('.confirm') as HTMLButtonElement).addEventListener('click', () =>
    respond('confirmed')
  );
  (manualGuideEl.querySelector('.cancel') as HTMLButtonElement).addEventListener('click', () =>
    respond('cancelled')
  );
  const copyBtn = manualGuideEl.querySelector('.copy') as HTMLButtonElement;
  const selectFallback = () => {
    const range = document.createRange();
    range.selectNodeContents(codeEl);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    copyBtn.textContent = '已选中，按 Ctrl+C';
  };
  copyBtn.addEventListener('click', () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(suggestion.command)
        .then(() => {
          copyBtn.textContent = '已复制';
        })
        .catch(selectFallback);
    } else {
      selectFallback();
    }
    setTimeout(() => {
      if (!manualGuideEl.classList.contains('hidden')) copyBtn.textContent = '复制命令';
    }, 1_500);
  });

  const statusEl = manualGuideEl.querySelector('.status') as HTMLElement;
  const paint = () => {
    const remainSec = Math.max(0, Math.ceil((suggestion.endsAt - Date.now()) / 1_000));
    statusEl.textContent = `在终端手工敲入并回车，再点「已执行完，喂给 AI」· 剩余 ${remainSec}s`;
  };
  paint();
  manualGuideEl.classList.remove('hidden');
  manualTimer = setInterval(() => {
    if (suggestion.endsAt <= Date.now()) {
      hideManualGuide();
      return;
    }
    paint();
  }, 1_000);
}

function toolLabel(tool: string): string {
  const labels: Record<string, string> = {
    list_sessions: '查找终端会话',
    send_command: '执行终端命令',
    read_output: '读取命令输出',
    wait_output: '等待终端输出',
    send_key: '发送终端按键',
    screen_snapshot: '读取终端画面',
    upload_file: '上传文件',
    download_file: '下载文件',
    get_shared_context: '读取共享会话',
    append_shared_context: '写入共享会话',
  };
  return labels[tool] ?? tool;
}

function renderApprovals(approvals: StateMessage['approvals']) {
  approvalsEl.textContent = '';
  if (!initialModeLoaded || currentAgentMode === 'manual') return;
  for (const approval of approvals) {
    const div = document.createElement('div');
    div.className = approval.redline ? 'approval redline' : 'approval';
    div.innerHTML = `
      <div class="title"></div>
      <div class="redline-warning hidden"></div>
      <div class="purpose"></div>
      <div class="summary"></div>
      <div class="actions">
        <button class="approve">批准执行</button>
        <button class="deny">拒绝</button>
      </div>`;
    (div.querySelector('.title') as HTMLElement).textContent = `需要批准：${toolLabel(
      approval.tool
    )}${approval.sessionId ? ` · 终端 ${approval.sessionId.slice(0, 14)}` : ''}`;
    if (approval.redline) {
      const warning = div.querySelector('.redline-warning') as HTMLElement;
      warning.classList.remove('hidden');
      warning.textContent = `${approval.redline.title}：${approval.redline.details.join('；')}`;
      (div.querySelector('.approve') as HTMLButtonElement).textContent = '二次确认并批准';
    }
    const purposeEl = div.querySelector('.purpose') as HTMLElement;
    if (approval.purpose) purposeEl.textContent = `功能：${approval.purpose}`;
    else purposeEl.remove();
    (div.querySelector('.summary') as HTMLElement).textContent = approval.summary;
    (div.querySelector('.approve') as HTMLButtonElement).addEventListener('click', () => {
      postToBackground({
        kind: 'approval-response',
        requestId: approval.requestId,
        approved: true,
      });
    });
    (div.querySelector('.deny') as HTMLButtonElement).addEventListener('click', () => {
      postToBackground({
        kind: 'approval-response',
        requestId: approval.requestId,
        approved: false,
      });
    });
    approvalsEl.appendChild(div);
  }
}

function renderFooterStatus() {
  if (!initialModeLoaded) {
    panelFootEl.textContent = '所有工具调用都会写入审计日志';
    setActivity('就绪');
    return;
  }
  const manual = currentAgentMode === 'manual';
  panelFootEl.textContent = manual
    ? '命令由你手工执行，工具调用仍会写入审计日志'
    : '工具操作会经过审批并写入审计日志';

  if (!lastState || !lastState.connected) {
    setActivity(
      lastState ? '未连接本地服务 · 请打开设置' : manual ? '手工模式 · 等待建议命令' : '就绪 · 等待审批'
    );
    return;
  }
  if (!manual && lastState.approvals.length > 0) {
    setActivity(`等待审批 · ${lastState.approvals.length} 项`, true);
    return;
  }
  if (manual && activeManualSuggestion(lastState)) {
    setActivity('请在终端手工执行命令，再点「已执行完，喂给 AI」');
    return;
  }
  setActivity(manual ? '已连接 · 等待 Agent 给出建议命令' : '已连接 · 等待审批');
}

function renderState(state: StateMessage) {
  lastState = state;
  if (state.connected) shownErrors.clear();
  agentConnected = state.agentConnected;
  statusDot.className = `dot ${state.connected ? 'dot-on' : 'dot-off'}`;
  statusDot.title = state.connected ? '本地服务已连接' : '本地服务未连接';
  modeStatus.textContent = agentConnected
    ? `本地 Agent 已连接${state.agentNames.length ? ` · ${state.agentNames.join('、')}` : ''}`
    : '等待本地 Agent（MCP）';
  modeStatus.className = `mode-status ${agentConnected ? 'ok' : ''}`;

  sessionSelect.textContent = '';
  if (state.sessions.length === 0) {
    selectedSessionId = '';
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '未连接终端';
    sessionSelect.appendChild(option);
    sessionSelect.disabled = true;
  } else {
    sessionSelect.disabled = false;
    for (const session of state.sessions) {
      const option = document.createElement('option');
      option.value = session.sessionId;
      option.textContent = `${session.title} (${session.profileId})`;
      sessionSelect.appendChild(option);
    }
    if (!state.sessions.some((session) => session.sessionId === selectedSessionId)) {
      selectedSessionId = state.sessions[0]?.sessionId ?? '';
    }
    sessionSelect.value = selectedSessionId;
  }

  renderApprovals(state.approvals);
  renderManualGuide(state);
  renderFooterStatus();

  const hookHint = document.getElementById('hook-hint');
  if (hookHint) {
    hookHint.classList.toggle('hidden', !(state.connected && state.sessions.length === 0));
  }
}

function handleChatEvent(message: ChatEventMessage['message']) {
  const payload = message.payload;
  switch (message.type) {
    case 'shared_context_event': {
      const entry = payload.entry as
        { source?: string; role?: string; content?: string } | undefined;
      if (entry?.source === 'mcp' && entry.content) {
        removeEmptyHint();
        addSharedAgentMessage(entry.role ?? 'note', entry.content);
      }
      break;
    }
    case 'error': {
      const raw = 'message' in payload ? payload.message : undefined;
      addErrorMessage(translateDaemonError(String(raw ?? '未知错误')));
      break;
    }
    default:
      break;
  }
}

port.onMessage.addListener((msg: PortMessage) => {
  if (msg.kind === 'state') {
    renderState(msg);
  } else if (msg.kind === 'chat-event') {
    handleChatEvent(msg.message);
  } else if (msg.kind === 'pacing') {
    renderPacing(msg.state);
  }
});

function renderAgentMode(value: unknown) {
  currentAgentMode = value === 'manual' ? 'manual' : 'approval';
  const manual = currentAgentMode === 'manual';
  agentModeBar.classList.toggle('mode-manual', manual);
  agentModeBar.classList.toggle('mode-approval', !manual);
  agentModeBadge.textContent = manual ? '手工模式' : '审批模式';
  agentModeNote.textContent = manual ? 'AI 给建议，手工敲入' : '写入工具需审批';
  emptyModeDescText.textContent = manual
    ? '只在终端页给出建议命令、由你手工敲入，这里显示 Agent 的共享上下文。'
    : '在命令执行前显示审批卡片，并在这里显示 Agent 的共享上下文。';
  renderApprovals(lastState?.approvals ?? []);
  renderManualGuide(lastState);
  if (manual) hidePacing();
  renderFooterStatus();
}

void chrome.storage.sync
  .get(SETTINGS_KEY)
  .then((stored) => {
    const settings = stored[SETTINGS_KEY] as { agentMode?: unknown } | undefined;
    initialModeLoaded = true;
    renderAgentMode(settings?.agentMode);
  })
  .catch(() => {
    initialModeLoaded = true;
    renderAgentMode('approval');
  });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes[SETTINGS_KEY]) {
    const next = changes[SETTINGS_KEY].newValue as { agentMode?: unknown } | undefined;
    initialModeLoaded = true;
    renderAgentMode(next?.agentMode);
  }
});

postToBackground({ kind: 'get-state' });

sessionSelect.addEventListener('change', () => {
  selectedSessionId = sessionSelect.value;
});

document.getElementById('open-options')!.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});
document.getElementById('empty-options-link')?.addEventListener('click', (ev) => {
  ev.preventDefault();
  chrome.runtime.openOptionsPage();
});

pacingSkipBtn.addEventListener('click', () => {
  pacingSkipBtn.classList.add('hidden');
  postToBackground({ kind: 'skip-pacing', sessionId: pacingSessionId });
});
