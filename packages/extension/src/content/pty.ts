/**
 * Heuristics that distinguish a PTY byte stream from unrelated binary
 * WebSocket traffic (analytics, protobuf heartbeats, ...). Terminal output is
 * overwhelmingly printable text, whitespace, ESC sequences and UTF-8.
 */
export function isPtyLikeBytes(data: ArrayBuffer): boolean {
  const bytes = new Uint8Array(data);
  const n = Math.min(bytes.length, 2048);
  if (n === 0) return false;
  let good = 0;
  for (let i = 0; i < n; i++) {
    const b = bytes[i]!;
    if (
      (b >= 0x20 && b <= 0x7e) || // printable ASCII
      b === 0x0a ||
      b === 0x0d ||
      b === 0x09 ||
      b === 0x1b || // \n \r \t ESC
      b >= 0x80 // UTF-8 lead/continuation bytes (CJK output etc.)
    ) {
      good++;
    }
  }
  return good / n >= 0.9;
}

/**
 * noVNC/websockify servers greet with a 12-byte RFB version frame, e.g.
 * "RFB 003.008\n". It looks like printable PTY text, so the generic
 * isPtyLikeBytes() heuristic alone would adopt a VNC socket as a terminal and
 * then feed framebuffer pixels into read_output.
 */
export function isRfbHandshake(data: string | ArrayBuffer): boolean {
  if (typeof data === 'string') return /^RFB 003\.\d{3}\n/.test(data);
  const b = new Uint8Array(data);
  if (b.length < 12) return false;
  return (
    b[0] === 0x52 && b[1] === 0x46 && b[2] === 0x42 && b[3] === 0x20 && // "RFB "
    b[4] === 0x30 && b[5] === 0x30 && b[6] === 0x33 && b[7] === 0x2e && // "003."
    b[8]! >= 0x30 && b[8]! <= 0x39 &&
    b[9]! >= 0x30 && b[9]! <= 0x39 &&
    b[10]! >= 0x30 && b[10]! <= 0x39 &&
    b[11] === 0x0a
  );
}

/** noVNC's default websockify path (app/ui.js: `UI.initSetting('path', 'websockify')`). */
export function isVncWebsockifyUrl(url: string): boolean {
  return /\/websockify(?:[/?#]|$)/i.test(url);
}
