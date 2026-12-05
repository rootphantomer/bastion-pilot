import { describe, expect, it } from 'vitest';
import { bearerToken } from '../src/mcpServer.js';

describe('MCP HTTP Bearer gate', () => {
  it('parses long credentials without regex backtracking', () => {
    const token = 'a'.repeat(4096);
    expect(bearerToken(`Bearer ${token}`)).toBe(token);
    expect(bearerToken(`bearer\t${' '.repeat(4096)}${token}`)).toBe(token);
  });

  it('rejects malformed headers', () => {
    expect(bearerToken('')).toBeUndefined();
    expect(bearerToken('Bearer')).toBeUndefined();
    expect(bearerToken('Bearer    ')).toBeUndefined();
    expect(bearerToken('Basic abc')).toBeUndefined();
  });
});
