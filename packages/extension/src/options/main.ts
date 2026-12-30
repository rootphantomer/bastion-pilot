import {
  DEFAULT_SUGGEST_COMMAND_TIMEOUT_MS,
  MAX_SUGGEST_COMMAND_TIMEOUT_MS,
  MIN_SUGGEST_COMMAND_TIMEOUT_MS,
} from '@bastion-pilot/protocol';
import { pairUrlFromDaemonUrl } from '../pairing.js';

/**
 * Options page: daemon pairing and per-site grants. Access is strictly
 * opt-in — the extension only runs on origins listed here.
 */

const SETTINGS_KEY = 'settings';
const DEFAULT_HUMAN_TYPING_DELAY_MS = 30_000;
const MIN_HUMAN_TYPING_DELAY_S = 1;
const MAX_HUMAN_TYPING_DELAY_S = 300;
const MIN_MANUAL_SUGGEST_TIMEOUT_S = MIN_SUGGEST_COMMAND_TIMEOUT_MS / 1_000;
const MAX_MANUAL_SUGGEST_TIMEOUT_S = MAX_SUGGEST_COMMAND_TIMEOUT_MS / 1_000;
const DEFAULT_MANUAL_SUGGEST_TIMEOUT_S = DEFAULT_SUGGEST_COMMAND_TIMEOUT_MS / 1_000;

interface SiteEntry {
  origin: string;
  profileId?: string;
}

interface Settings {
  daemonUrl: string;
  token: string;
  sites: SiteEntry[];
  defaultWaitMs?: number;
  hiddenSentinel?: boolean;
  humanTyping?: boolean;
  humanTypingDelayMs?: number;
  llmPurpose?: boolean;
  agentMode?: 'approval' | 'manual';
  manualSuggestTimeoutMs?: number;
}

const DEFAULTS: Settings = {
  daemonUrl: 'ws://127.0.0.1:8765',
  token: '',
  sites: [],
  hiddenSentinel: false,
  humanTyping: false,
  humanTypingDelayMs: DEFAULT_HUMAN_TYPING_DELAY_MS,
  llmPurpose: false,
  agentMode: 'approval',
  manualSuggestTimeoutMs: DEFAULT_SUGGEST_COMMAND_TIMEOUT_MS,
};

const urlInput = document.getElementById('daemon-url') as HTMLInputElement;
const tokenInput = document.getElementById('token') as HTMLInputElement;
const pairBtn = document.getElementById('pair-btn') as HTMLButtonElement;
const saveBtn = document.getElementById('save-btn') as HTMLButtonElement;
const testBtn = document.getElementById('test-btn') as HTMLButtonElement;
const testResult = document.getElementById('test-result') as HTMLElement;
const siteInput = document.getElementById('site-input') as HTMLInputElement;
const addSiteBtn = document.getElementById('add-site-btn') as HTMLButtonElement;
const siteList = document.getElementById('site-list') as HTMLUListElement;
const permissionHint = document.getElementById('permission-hint') as HTMLElement;
const hiddenSentinelInput = document.getElementById('hidden-sentinel') as HTMLInputElement;
const sentinelResult = document.getElementById('sentinel-result') as HTMLElement;
const humanTypingInput = document.getElementById('human-typing') as HTMLInputElement;
const humanTypingDelayInput = document.getElementById('human-typing-delay') as HTMLInputElement;
const humanTypingResult = document.getElementById('human-typing-result') as HTMLElement;
const llmPurposeInput = document.getElementById('llm-purpose') as HTMLInputElement;
const llmPurposeResult = document.getElementById('llm-purpose-result') as HTMLElement;
const agentModeSelect = document.getElementById('agent-mode') as HTMLSelectElement;
const agentModeHint = document.getElementById('agent-mode-hint') as HTMLElement;
const agentModeResult = document.getElementById('agent-mode-result') as HTMLElement;
const manualSettingsSection = document.getElementById('manual-settings-section') as HTMLElement;
const manualSuggestTimeoutInput = document.getElementById('manual-suggest-timeout') as HTMLInputElement;
const manualSuggestTimeoutResult = document.getElementById('manual-suggest-timeout-result') as HTMLElement;
const terminalBehaviorSection = document.getElementById('terminal-behavior-section') as HTMLElement;
const approvalSettingsSection = document.getElementById('approval-settings-section') as HTMLElement;

const AGENT_MODE_HINTS: Record<'approval' | 'manual', string> = {
  approval:
    '审批模式（默认）：agent 通过 MCP 调用 send_command 等写入工具，由你在侧边栏或系统通知审批。下方显示「终端行为」和「审批与审计」设置；此模式下不开放 suggest_command。',
  manual:
    '手工模式：agent 不调用写入工具，只用 suggest_command 在右侧栏给出建议命令，由你手工敲入执行后点「已执行完，喂给 AI」回传输出。请保持右侧栏打开；审批专属功能开关已隐藏（原值保留，切回审批模式恢复），下方可以设置建议命令等待超时（默认 5 分钟）。',
};
document.querySelector('.ver')!.textContent = `v${chrome.runtime.getManifest().version}`;

let settings: Settings = { ...DEFAULTS };

async function load() {
  try {
    const stored = (await chrome.storage.sync.get(SETTINGS_KEY)) as Record<string, unknown>;
    settings = { ...DEFAULTS, ...((stored[SETTINGS_KEY] as Partial<Settings>) ?? {}) };
  } catch {
    settings = { ...DEFAULTS };
  }
  urlInput.value = settings.daemonUrl;
  tokenInput.value = settings.token;
  hiddenSentinelInput.checked = settings.hiddenSentinel === true;
  humanTypingInput.checked = settings.humanTyping === true;
  syncHumanTypingDelayEnabled();
  humanTypingDelayInput.value = String(
    Math.round((settings.humanTypingDelayMs ?? DEFAULT_HUMAN_TYPING_DELAY_MS) / 1_000)
  );
  llmPurposeInput.checked = settings.llmPurpose === true;
  manualSuggestTimeoutInput.value = String(
    Math.round(
      (settings.manualSuggestTimeoutMs ?? DEFAULT_SUGGEST_COMMAND_TIMEOUT_MS) / 1_000
    )
  );
  applyAgentModeVisibility();
  renderSites();
}

function applyAgentModeVisibility() {
  const mode = settings.agentMode === 'manual' ? 'manual' : 'approval';
  settings.agentMode = mode;
  agentModeSelect.value = mode;
  const hidden = mode === 'manual';
  manualSettingsSection.classList.toggle('hidden', !hidden);
  terminalBehaviorSection.classList.toggle('hidden', hidden);
  approvalSettingsSection.classList.toggle('hidden', hidden);
  agentModeHint.textContent = AGENT_MODE_HINTS[mode];

  let index = 0;
  for (const section of document.querySelectorAll<HTMLElement>('main.wrap > section')) {
    if (section.classList.contains('hidden')) continue;
    index += 1;
    const badge = section.querySelector('h2 span');
    if (badge) badge.textContent = String(index).padStart(2, '0');
  }
}

async function save() {
  settings.daemonUrl = urlInput.value.trim() || DEFAULTS.daemonUrl;
  settings.token = tokenInput.value.trim();
  await chrome.storage.sync.set({ [SETTINGS_KEY]: settings });
  setTestResult('已保存，插件将很快重新连接。', 'ok');
}

function setTestResult(text: string, cls: 'ok' | 'err' | '') {
  testResult.textContent = text;
  testResult.className = `result ${cls}`;
}

saveBtn.addEventListener('click', () => void save());

pairBtn.addEventListener('click', async () => {
  setTestResult('正在与本地 daemon 配对…', '');
  pairBtn.disabled = true;
  try {
    const pairUrl = pairUrlFromDaemonUrl(urlInput.value.trim() || DEFAULTS.daemonUrl);
    if (!pairUrl) throw new Error('daemon URL 无效');
    const res = await fetch(pairUrl, {
      cache: 'no-store',
      headers: { 'x-bastion-pilot-pair': '1' },
    });
    if (!res.ok) throw new Error(`daemon 返回 ${res.status}`);
    const data = (await res.json()) as { token?: unknown };
    if (typeof data.token !== 'string' || !data.token) throw new Error('响应缺少 token');
    tokenInput.value = data.token;
    setTestResult('已获取配对令牌，点击“保存连接”生效。', 'ok');
  } catch (err) {
    setTestResult(
      `自动配对失败：${err instanceof Error ? err.message : String(err)}。请确认 daemon 已启动，或手动填写令牌。`,
      'err'
    );
  } finally {
    pairBtn.disabled = false;
  }
});

hiddenSentinelInput.addEventListener('change', () => {
  settings.hiddenSentinel = hiddenSentinelInput.checked;
  sentinelResult.textContent = '正在保存…';
  sentinelResult.className = 'result';
  chrome.storage.sync
    .set({ [SETTINGS_KEY]: settings })
    .then(() => {
      sentinelResult.textContent = '已保存，新命令立即生效。';
      sentinelResult.className = 'result ok';
    })
    .catch((err) => {
      sentinelResult.textContent = `保存失败：${(err as Error).message}`;
      sentinelResult.className = 'result err';
    });
});

function syncHumanTypingDelayEnabled() {
  humanTypingDelayInput.disabled = !humanTypingInput.checked;
}

function normalizedHumanTypingDelaySeconds(): number {
  const raw = Number.parseInt(humanTypingDelayInput.value, 10);
  const seconds = Number.isFinite(raw) ? raw : DEFAULT_HUMAN_TYPING_DELAY_MS / 1_000;
  return Math.min(MAX_HUMAN_TYPING_DELAY_S, Math.max(MIN_HUMAN_TYPING_DELAY_S, seconds));
}

function saveHumanTypingSettings() {
  const seconds = normalizedHumanTypingDelaySeconds();
  humanTypingDelayInput.value = String(seconds);
  settings.humanTyping = humanTypingInput.checked;
  settings.humanTypingDelayMs = seconds * 1_000;
  humanTypingResult.textContent = '正在保存…';
  humanTypingResult.className = 'result';
  chrome.storage.sync
    .set({ [SETTINGS_KEY]: settings })
    .then(() => {
      humanTypingResult.textContent = '已保存，之后的 send_command 立即生效。';
      humanTypingResult.className = 'result ok';
    })
    .catch((err) => {
      humanTypingResult.textContent = `保存失败：${(err as Error).message}`;
      humanTypingResult.className = 'result err';
    });
}

humanTypingInput.addEventListener('change', () => {
  syncHumanTypingDelayEnabled();
  saveHumanTypingSettings();
});
humanTypingDelayInput.addEventListener('change', saveHumanTypingSettings);

llmPurposeInput.addEventListener('change', () => {
  settings.llmPurpose = llmPurposeInput.checked;
  llmPurposeResult.textContent = '正在保存…';
  llmPurposeResult.className = 'result';
  chrome.storage.sync
    .set({ [SETTINGS_KEY]: settings })
    .then(() => {
      llmPurposeResult.textContent = '已保存，新审批立即生效。';
      llmPurposeResult.className = 'result ok';
    })
    .catch((err) => {
      llmPurposeResult.textContent = `保存失败：${(err as Error).message}`;
      llmPurposeResult.className = 'result err';
    });
});

function normalizedManualSuggestTimeoutSeconds(): number {
  const raw = Number.parseInt(manualSuggestTimeoutInput.value, 10);
  const seconds = Number.isFinite(raw) ? raw : DEFAULT_MANUAL_SUGGEST_TIMEOUT_S;
  return Math.min(MAX_MANUAL_SUGGEST_TIMEOUT_S, Math.max(MIN_MANUAL_SUGGEST_TIMEOUT_S, seconds));
}

function saveManualSuggestTimeout() {
  const seconds = normalizedManualSuggestTimeoutSeconds();
  manualSuggestTimeoutInput.value = String(seconds);
  settings.manualSuggestTimeoutMs = seconds * 1_000;
  manualSuggestTimeoutResult.textContent = '正在保存…';
  manualSuggestTimeoutResult.className = 'result';
  chrome.storage.sync
    .set({ [SETTINGS_KEY]: settings })
    .then(() => {
      manualSuggestTimeoutResult.textContent = '已保存，之后的建议命令立即生效。';
      manualSuggestTimeoutResult.className = 'result ok';
    })
    .catch((err) => {
      manualSuggestTimeoutResult.textContent = `保存失败：${(err as Error).message}`;
      manualSuggestTimeoutResult.className = 'result err';
    });
}

manualSuggestTimeoutInput.addEventListener('change', saveManualSuggestTimeout);

function saveAgentMode() {
  settings.agentMode = agentModeSelect.value === 'manual' ? 'manual' : 'approval';
  applyAgentModeVisibility();
  agentModeResult.textContent = '正在保存…';
  agentModeResult.className = 'result';
  chrome.storage.sync
    .set({ [SETTINGS_KEY]: settings })
    .then(() => {
      agentModeResult.textContent =
        '已保存，当前模式立即生效；已连上的 MCP 会话工具列表会自动更新，无需重连，可调 get_config 核对。';
      agentModeResult.className = 'result ok';
    })
    .catch((err) => {
      agentModeResult.textContent = `保存失败：${(err as Error).message}`;
      agentModeResult.className = 'result err';
    });
}

agentModeSelect.addEventListener('change', saveAgentMode);

testBtn.addEventListener('click', () => {
  const url = urlInput.value.trim() || DEFAULTS.daemonUrl;
  const token = tokenInput.value.trim();
  if (!token) {
    setTestResult('请先填写配对令牌。', 'err');
    return;
  }
  testBtn.disabled = true;
  setTestResult('正在连接…', '');
  testConnection(url, token)
    .then((result) => setTestResult(result, result.startsWith('连接成功') ? 'ok' : 'err'))
    .catch((err) => setTestResult(`失败：${(err as Error).message}`, 'err'))
    .finally(() => {
      testBtn.disabled = false;
    });
});

function testConnection(url: string, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (result: string) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(new Error('连接超时——本地服务是否已启动？'));
    }, 5_000);
    const ws = new WebSocket(url);
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          v: 1,
          id: `test-${Date.now()}`,
          ts: Date.now(),
          type: 'hello',
          payload: { token, role: 'brain', name: 'options-test', version: '0' },
        })
      );
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        clearTimeout(timer);
        if (msg.type === 'welcome')
          done(`连接成功（服务版本 ${msg.payload?.daemonVersion ?? '?'}）`);
        else if (msg.type === 'error')
          done(`本地服务拒绝连接：${msg.payload?.message ?? '未知错误'}`);
        ws.close();
      } catch {
        /* ignore */
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      done('无法连接本地服务（地址错误或服务未启动）');
    };
  });
}

/* ----------------------- sites ----------------------- */

function normalizeOrigin(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

function matchPattern(origin: string): string | null {
  try {
    const url = new URL(origin);
    return `${url.protocol}//${url.host}/*`;
  } catch {
    return null;
  }
}

addSiteBtn.addEventListener('click', () => {
  const origin = normalizeOrigin(siteInput.value);
  if (!origin) {
    permissionHint.textContent = '请输入有效的 http(s) 站点，例如 https://bastion.example.com';
    return;
  }
  if (settings.sites.some((s) => s.origin === origin)) {
    permissionHint.textContent = '这个站点已经授予权限。';
    return;
  }
  const pattern = matchPattern(origin)!;
  chrome.permissions
    .request({ origins: [pattern] })
    .then((granted) => {
      if (!granted) {
        permissionHint.textContent = '未授予权限。';
        return;
      }
      settings.sites = [...settings.sites, { origin, profileId: 'generic-xterm' }];
      siteInput.value = '';
      permissionHint.textContent = '';
      return chrome.storage.sync.set({ [SETTINGS_KEY]: settings }).then(renderSites);
    })
    .catch((err) => {
      permissionHint.textContent = `操作失败：${(err as Error).message}`;
    });
});

function renderSites() {
  siteList.textContent = '';
  if (settings.sites.length === 0) {
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = '尚未添加站点，请在上方输入堡垒机地址。';
    siteList.appendChild(li);
    return;
  }
  for (const site of settings.sites) {
    const li = document.createElement('li');

    const origin = document.createElement('span');
    origin.className = 'origin';
    origin.textContent = site.origin;
    li.appendChild(origin);

    const select = document.createElement('select');
    select.title = '站点类型';
    for (const profile of [
      { id: 'generic-xterm', name: '通用 xterm.js' },
      { id: 'jumpserver', name: 'JumpServer' },
      { id: 'teleport', name: 'Teleport（实验性）' },
      { id: 'qizhi', name: '齐治（实验性）' },
      { id: 'anheng-mingyu', name: 'mingyu V2.0（实验性）' },
      { id: 'aliyun-bastionhost', name: '阿里云堡垒机（实验性）' },
    ]) {
      const option = document.createElement('option');
      option.value = profile.id;
      option.textContent = profile.name;
      select.appendChild(option);
    }
    select.value = site.profileId ?? 'generic-xterm';
    select.addEventListener('change', () => {
      site.profileId = select.value;
      void chrome.storage.sync.set({ [SETTINGS_KEY]: settings });
    });
    li.appendChild(select);

    const remove = document.createElement('button');
    remove.className = 'remove';
    remove.textContent = '移除';
    remove.addEventListener('click', () => {
      const pattern = matchPattern(site.origin);
      const forget = () => {
        settings.sites = settings.sites.filter((s) => s.origin !== site.origin);
        void chrome.storage.sync.set({ [SETTINGS_KEY]: settings }).then(renderSites);
      };
      if (pattern) {
        chrome.permissions
          .remove({ origins: [pattern] })
          .then(forget)
          .catch(forget);
      } else {
        forget();
      }
    });
    li.appendChild(remove);

    siteList.appendChild(li);
  }
}

void load();
