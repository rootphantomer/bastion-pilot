import { describe, expect, it } from 'vitest';
import { pairUrlFromDaemonUrl } from '../src/pairing.js';

describe('daemon pairing URL', () => {
  it('derives the local http /pair endpoint from ws://', () => {
    expect(pairUrlFromDaemonUrl('ws://127.0.0.1:8765')).toBe('http://127.0.0.1:8765/pair');
  });

  it('uses https for wss:// and drops path and query', () => {
    expect(pairUrlFromDaemonUrl('wss://relay.example.com:443/ws?x=1')).toBe(
      'https://relay.example.com/pair'
    );
  });

  it('rejects non-websocket URLs', () => {
    expect(pairUrlFromDaemonUrl('http://127.0.0.1:8765')).toBeNull();
    expect(pairUrlFromDaemonUrl('not a url')).toBeNull();
  });
});
