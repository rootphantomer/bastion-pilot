import { describe, expect, it } from 'vitest';
import { pacingText } from '../src/pacing.js';

describe('pacingText', () => {
  it('renders queue position and the countdown', () => {
    expect(pacingText({ status: 'queued', ahead: 2 }).text).toContain('前方 2 条命令');
    const waiting = pacingText(
      { status: 'waiting', endsAt: 10_000, totalMs: 30_000, queuedBehind: 1 },
      9_100
    );
    expect(waiting.text).toContain('1s 后输入命令');
    expect(waiting.text).toContain('共 30s');
    expect(waiting.text).toContain('队列 1');
    expect(waiting.done).toBe(false);
  });

  it('reports finished states for typing, idle and an elapsed wait', () => {
    expect(pacingText({ status: 'waiting', endsAt: 1_000, totalMs: 30_000 }, 1_001)).toEqual({
      text: '模拟人工：正在输入命令…',
      done: true,
    });
    expect(pacingText({ status: 'typing' }).done).toBe(true);
    expect(pacingText({ status: 'idle' }).done).toBe(true);
  });
});
