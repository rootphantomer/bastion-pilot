/**
 * Human-typing pacing events. The terminal session emits them while a command
 * waits before typing; the terminal page overlay and the side panel render the
 * same text from `pacingText`.
 */

export interface PacingEvent {
  status: 'waiting' | 'typing' | 'idle';
  /** Wait target and length (status "waiting"). */
  endsAt?: number;
  totalMs?: number;
}

export interface PacingText {
  text: string;
  /** True once the countdown is over or typing already started. */
  done: boolean;
}

export function pacingText(state: PacingEvent, now = Date.now()): PacingText {
  switch (state.status) {
    case 'waiting': {
      const total = Math.max(1, Math.ceil((state.totalMs ?? 0) / 1_000));
      const leftMs = (state.endsAt ?? 0) - now;
      if (leftMs <= 0) return { text: '模拟人工：正在输入命令…', done: true };
      return {
        text: `模拟人工：${Math.ceil(leftMs / 1_000)}s 后输入命令（共 ${total}s）`,
        done: false,
      };
    }
    case 'typing':
      return { text: '模拟人工：正在输入命令…', done: true };
    case 'idle':
      return { text: '', done: true };
  }
}
