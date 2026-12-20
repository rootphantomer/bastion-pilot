/**
 * Derive the daemon's local pairing endpoint from its WebSocket URL.
 * ws://host:port -> http://host:port/pair (wss -> https).
 */
export function pairUrlFromDaemonUrl(daemonUrl: string): string | null {
  try {
    const url = new URL(daemonUrl);
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    url.pathname = '/pair';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}
