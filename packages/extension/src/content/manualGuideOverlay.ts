export interface ManualGuideOverlayOptions {
  command: string;
  note?: string;
  timeoutMs: number;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Floating card shown on the bastion terminal page while suggest_command waits.
 * Pure DOM overlay: never writes into the PTY stream or xterm, never touches
 * socket/DOM input methods, so nothing here reaches the bastion recording as
 * synthetic input. Buttons block mousedown default to keep terminal focus.
 */
export class ManualGuideOverlay {
  private readonly el: HTMLDivElement;
  private readonly statusEl: HTMLDivElement;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly endsAt: number;
  private closed = false;

  constructor(opts: ManualGuideOverlayOptions) {
    this.endsAt = Date.now() + Math.max(50, opts.timeoutMs);

    const card = document.createElement('div');
    card.id = 'bastion-pilot-manual-guide';
    Object.assign(card.style, {
      position: 'fixed',
      right: '18px',
      bottom: '64px',
      width: 'min(540px, calc(100vw - 36px))',
      boxSizing: 'border-box',
      zIndex: '2147483647',
      padding: '14px 16px',
      borderRadius: '12px',
      background: 'rgba(16, 32, 36, 0.96)',
      color: '#f3fbf9',
      font: '13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif',
      boxShadow: '0 10px 32px rgba(0, 0, 0, 0.35)',
      border: '1px solid rgba(110, 231, 183, 0.35)',
    });

    const title = document.createElement('div');
    title.textContent = 'BastionPilot · 请手工输入以下命令';
    Object.assign(title.style, {
      fontWeight: '700',
      fontSize: '14px',
      marginBottom: '6px',
      color: '#6ee7b7',
    });
    card.appendChild(title);

    if (opts.note && opts.note.trim()) {
      const note = document.createElement('div');
      note.textContent = opts.note;
      Object.assign(note.style, {
        marginBottom: '8px',
        color: '#d1fae5',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      });
      card.appendChild(note);
    }

    const code = document.createElement('code');
    code.textContent = opts.command;
    Object.assign(code.style, {
      display: 'block',
      padding: '10px 12px',
      borderRadius: '8px',
      background: 'rgba(0, 0, 0, 0.38)',
      color: '#f8fafc',
      font: '600 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-all',
      userSelect: 'all',
      marginBottom: '10px',
    });
    card.appendChild(code);

    const actions = document.createElement('div');
    Object.assign(actions.style, {
      display: 'flex',
      flexWrap: 'wrap',
      gap: '8px',
      alignItems: 'center',
      marginBottom: '8px',
    });

    const makeButton = (
      label: string,
      bg: string,
      color: string,
      onClick: () => void
    ): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      Object.assign(btn.style, {
        padding: '6px 12px',
        borderRadius: '7px',
        border: 'none',
        cursor: 'pointer',
        font: '600 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif',
        background: bg,
        color,
      });
      btn.addEventListener('mousedown', (ev) => ev.preventDefault());
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        onClick();
      });
      return btn;
    };

    const status = document.createElement('div');
    Object.assign(status.style, {
      fontSize: '12px',
      color: '#94a3b8',
    });
    this.statusEl = status;

    const copyBtn = makeButton('复制命令', 'rgba(148, 163, 184, 0.2)', '#f3fbf9', () => {
      void copyCommand(opts.command, code).then((result) => {
        copyBtn.textContent =
          result === 'copied' ? '已复制' : result === 'selected' ? '已选中，按 Ctrl+C' : '请手动选中复制';
        setTimeout(() => {
          if (!this.closed) copyBtn.textContent = '复制命令';
        }, 1_500);
      });
    });
    const confirmBtn = makeButton('已执行完，读取结果', '#10b981', '#052e16', () => {
      opts.onConfirm();
    });
    const cancelBtn = makeButton('结束引导', 'rgba(248, 113, 113, 0.18)', '#fecaca', () => {
      opts.onCancel();
    });

    actions.appendChild(confirmBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(cancelBtn);
    card.appendChild(actions);
    card.appendChild(status);

    this.el = card;
    const paintStatus = () => {
      const remainSec = Math.max(0, Math.ceil((this.endsAt - Date.now()) / 1_000));
      this.statusEl.textContent =
        `在终端里手工敲入并回车；跑完后点「已执行完，读取结果」。等待中 · 剩余 ${remainSec}s`;
    };
    paintStatus();
    this.timer = setInterval(paintStatus, 1_000);

    (document.body ?? document.documentElement).appendChild(card);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.el.remove();
  }
}

async function copyCommand(
  command: string,
  codeEl: HTMLElement
): Promise<'copied' | 'selected' | 'failed'> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(command);
      return 'copied';
    }
  } catch {
    /* fall through to selection fallback */
  }
  try {
    const range = document.createRange();
    range.selectNodeContents(codeEl);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return 'selected';
  } catch {
    return 'failed';
  }
}
