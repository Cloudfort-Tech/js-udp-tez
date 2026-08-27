import { describe, expect, it } from 'vitest';

import {
  base64ToBytes,
  bytesToBase64,
  encodeBinaryEnvelope,
  encodeEnvelope,
  ENVELOPE_PREFIX,
  tryDecodeEnvelope,
} from '../src/data.js';

describe('envelope channel (legacy structured data over chat)', () => {
  it('round-trips JSON payloads', () => {
    const text = encodeEnvelope(42, { move: [3, 4], player: 'silk' });
    expect(text.startsWith(ENVELOPE_PREFIX)).toBe(true);
    const env = tryDecodeEnvelope(text);
    expect(env).toEqual({ kind: 42, payload: { move: [3, 4], player: 'silk' } });
  });

  it('round-trips binary payloads through base64', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const env = tryDecodeEnvelope(encodeBinaryEnvelope(7, bytes));
    expect(env?.kind).toBe(7);
    expect(Array.from(env!.bytes!)).toEqual(Array.from(bytes));
  });

  it('rejects ordinary chat text', () => {
    expect(tryDecodeEnvelope('gg wp')).toBeNull();
    expect(tryDecodeEnvelope('')).toBeNull();
  });

  it('rejects malformed envelope bodies', () => {
    expect(tryDecodeEnvelope(ENVELOPE_PREFIX + 'not json')).toBeNull();
  });

  it('base64 helpers round-trip edge lengths', () => {
    for (const n of [0, 1, 2, 3, 61, 1000]) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);
      expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(Array.from(bytes));
    }
  });
});
