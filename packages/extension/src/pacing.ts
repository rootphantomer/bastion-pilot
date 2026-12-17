/**
 * Human-typing pacing events. The terminal session emits them while commands
 * wait in the FIFO queue; the terminal page overlay and the side panel render
 * the same text from `pacingText`.
 */

export interface PacingEvent {
  status: 'queued' | 'waiting' | 'typing' | 'idle';
  /** Commands ahead of this one when it entered the queue. */
  /** Session that owns the countdown, so the panel can route a skip back. */
  sessionId?: string;
  ahead?: number;
  /** Wait target and length (status "waiting"). */
  endsAt?: number;
  totalMs?: number;
  /** Commands queued behind the one that is starting now. */
  queuedBehind?: number;
}

export interface PacingText {
  text: string;
  /** True once the countdown is over or typing already started. */
  done: boolean;
}

export function pacingText(state: PacingEvent, now = Date.now()): PacingText {
  switch (state.status) {
    case 'queued': {
      const ahead = Math.max(0, state.ahead ?? 0);
      return { text: `模拟人工：排队中（前方 ${ahead} 条命令）`, done: false };
    }
    case 'waiting': {
      const total = Math.max(1, Math.ceil((state.totalMs ?? 0) / 1_000));
      const leftMs = (state.endsAt ?? 0) - now;
      if (leftMs <= 0) return { text: '模拟人工：正在输入命令…', done: true };
      const behind = state.queuedBehind ? `，队列 ${state.queuedBehind}` : '';
      return {
        text: `模拟人工：${Math.ceil(leftMs / 1_000)}s 后输入命令（共 ${total}s${behind}）`,
        done: false,
      };
    }
    case 'typing':
      return { text: '模拟人工：正在输入命令…', done: true };
    case 'idle':
      return { text: '', done: true };
  }
}
