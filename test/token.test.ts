import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { mintToken, TOKEN_LEN, verifyToken } from '../src/token.js';

/** Forge a correctly-signed token with an arbitrary expiry (seconds). */
function mintExpired(key: string, expiresAt: number): Uint8Array {
  const head = new Uint8Array(16);
  const view = new DataView(head.buffer);
  view.setBigUint64(0, 1234n, true); // nonce
  view.setBigUint64(8, BigInt(expiresAt), true);
  const tag = new Uint8Array(createHmac('sha256', key).update(head).digest());
  const token = new Uint8Array(TOKEN_LEN);
  token.set(head, 0);
  token.set(tag, 16);
  return token;
}

describe('HMAC-SHA256 auth tokens (48-byte engine format)', () => {
  it('mints a 48-byte token', async () => {
    const token = await mintToken('dev-secret', 60);
    expect(token).toBeInstanceOf(Uint8Array);
    expect(token.length).toBe(TOKEN_LEN);
  });

  it('verifies a fresh token', async () => {
    const token = await mintToken('dev-secret', 60);
    await expect(verifyToken('dev-secret', token)).resolves.toBe(true);
  });

  it('rejects a token minted with a different key', async () => {
    const token = await mintToken('dev-secret', 60);
    await expect(verifyToken('other-key', token)).resolves.toBe(false);
  });

  it('rejects tampered payloads', async () => {
    const token = await mintToken('dev-secret', 60);
    const bad = token.slice();
    bad[0] ^= 0xff; // flip a nonce byte
    await expect(verifyToken('dev-secret', bad)).resolves.toBe(false);
  });

  it('rejects expired tokens even when correctly signed', async () => {
    const expired = mintExpired('dev-secret', Math.floor(Date.now() / 1000) - 10);
    await expect(verifyToken('dev-secret', expired)).resolves.toBe(false);
  });

  it('rejects wrong-length tokens', async () => {
    await expect(verifyToken('dev-secret', new Uint8Array(10))).resolves.toBe(false);
  });

  it('embeds the expiry as u64 LE seconds', async () => {
    const before = Math.floor(Date.now() / 1000);
    const token = await mintToken('dev-secret', 120);
    const view = new DataView(token.buffer, token.byteOffset, token.byteLength);
    const expires = Number(view.getBigUint64(8, true));
    expect(expires).toBeGreaterThanOrEqual(before + 119);
    expect(expires).toBeLessThanOrEqual(before + 121);
  });
});
