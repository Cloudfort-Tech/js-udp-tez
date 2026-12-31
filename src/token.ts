/**
 * Handshake token minting — HMAC-SHA256 signed tokens with expiry, exact
 * mirror of the engine's `auth` module.
 *
 * Token layout (48 bytes):
 *
 * ```text
 * +----------+---------------+-----------------------------+
 * |  nonce   |  expires_at   |  HMAC-SHA256(nonce|expiry)  |
 * |  u64 LE  |  u64 LE secs  |  32 bytes                   |
 * +----------+---------------+-----------------------------+
 * ```
 *
 * When the engine runs without a configured key (dev/LAN mode) any bytes
 * pass; with a key, only unexpired, correctly signed tokens are accepted.
 * Production setups mint tokens server-side (e.g. in your login service)
 * and hand them to clients — never ship the shared key to clients.
 *
 * This module mints v1 (global-key) tokens only. When the engine runs with
 * `--auth-apps-mysql`, per-app v2 tokens (variable length, keyed by the
 * tenant's base64-decoded `tez_channels_apps.secret`) are also accepted —
 * mint those in your backend; the SDK passes any token bytes through
 * opaquely. See docs/SDK.md §Authentication in the engine repo for the
 * byte layout and a PHP minter example.
 *
 * Uses `node:crypto` when available, WebCrypto otherwise. Zero deps.
 */

export const TOKEN_LEN = 48;
const NONCE_LEN = 8;
const EXPIRY_LEN = 8;

let counter = 1n;

async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (subtle) {
    const cryptoKey = await subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ]);
    const sig = await subtle.sign('HMAC', cryptoKey, data as BufferSource);
    return new Uint8Array(sig);
  }
  // Node fallback (loaded lazily to keep the browser bundle clean).
  const { createHmac } = await import('node:crypto');
  const h = createHmac('sha256', key);
  h.update(data);
  return new Uint8Array(h.digest());
}

function nowSecs(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/** Mint a valid token for `key` expiring after `ttlSecs`. */
export async function mintToken(key: Uint8Array | string, ttlSecs: number): Promise<Uint8Array> {
  const keyBytes = typeof key === 'string' ? new TextEncoder().encode(key) : key;
  const head = new Uint8Array(NONCE_LEN + EXPIRY_LEN);
  const view = new DataView(head.buffer);
  const nonce = counter++;
  view.setBigUint64(0, BigInt.asUintN(64, nonce), true);
  view.setBigUint64(NONCE_LEN, BigInt.asUintN(64, nowSecs() + BigInt(Math.max(0, Math.floor(ttlSecs)))), true);

  const tag = await hmacSha256(keyBytes, head);
  const token = new Uint8Array(TOKEN_LEN);
  token.set(head, 0);
  token.set(tag, NONCE_LEN + EXPIRY_LEN);
  return token;
}

/** Verify a token against `key` (useful for tests and bridge services). */
export async function verifyToken(key: Uint8Array | string, token: Uint8Array): Promise<boolean> {
  if (token.length !== TOKEN_LEN) return false;
  const keyBytes = typeof key === 'string' ? new TextEncoder().encode(key) : key;
  const head = token.subarray(0, NONCE_LEN + EXPIRY_LEN);
  const tag = token.subarray(NONCE_LEN + EXPIRY_LEN);
  const expected = await hmacSha256(keyBytes, head);
  if (expected.length !== tag.length) return false;
  let ok = 0;
  for (let i = 0; i < tag.length; i++) ok |= expected[i] ^ tag[i];
  const view = new DataView(token.buffer, token.byteOffset + NONCE_LEN, EXPIRY_LEN);
  const expiresAt = view.getBigUint64(0, true);
  return ok === 0 && nowSecs() <= expiresAt;
}
