import { describe, expect, it } from 'vitest';
import { isPtyLikeBytes, isRfbHandshake, isVncWebsockifyUrl } from '../src/content/pty.js';

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer;

describe('RFB handshake detection', () => {
  it('recognizes noVNC version frames as strings and binary frames', () => {
    expect(isRfbHandshake('RFB 003.008\n')).toBe(true);
    expect(isRfbHandshake('RFB 003.003\n')).toBe(true);
    expect(isRfbHandshake(bytes('RFB 003.008\n'))).toBe(true);
  });

  it('does not mistake terminal output or pixel noise for RFB', () => {
    expect(isRfbHandshake('root@host:~# ')).toBe(false);
    expect(isRfbHandshake(bytes('$ echo hi\nhi\n'))).toBe(false);
    expect(isRfbHandshake(bytes('RFB 003.008'))).toBe(false);
    expect(isRfbHandshake(bytes('RFB 999.008\n'))).toBe(false);
    expect(isRfbHandshake(new ArrayBuffer(0))).toBe(false);
  });

  it('still lets the generic PTY heuristic accept prompts and reject pixels', () => {
    expect(isPtyLikeBytes(bytes('root@host:~# ls\nfile1  file2\n'))).toBe(true);
    expect(isPtyLikeBytes(new Uint8Array([0, 255, 12, 90, 3, 200]).buffer)).toBe(false);
  });
});

describe('noVNC websockify URL detection', () => {
  it('matches the default websockify path and nothing adjacent to it', () => {
    expect(isVncWebsockifyUrl('wss://10.0.0.1:6080/websockify?auth=abc')).toBe(true);
    expect(isVncWebsockifyUrl('ws://host/websockify/')).toBe(true);
    expect(isVncWebsockifyUrl('wss://host/api/terminal')).toBe(false);
    expect(isVncWebsockifyUrl('wss://host/websockify-extra')).toBe(false);
  });
});
