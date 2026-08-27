/**
 * Structured data channel on top of the frozen v1 protocol.
 *
 * The engine's client message set has no generic payload carrier (actions
 * are kind+target only), so the SDK multiplexes application data through
 * the reliable Chat channel with a reserved envelope prefix. Enveloped
 * traffic is relayed by the engine exactly like chat (room-scoped, sender
 * excluded) and stays fully compatible with any Tez server — no engine
 * changes required.
 *
 * Envelope: `"\u0000t1:" + JSON` where JSON is `{ k, p }` (typed payload)
 * or `{ k, b }` (base64 binary payload). Plain chat never starts with
 * `\u0000`, so real chat and envelopes are unambiguous.
 */

export const ENVELOPE_PREFIX = '\u0000t1:';

export interface Envelope {
  k: number;
  p?: unknown;
  b?: string;
}

/** Encode a structured payload into an envelope chat text. */
export function encodeEnvelope(kind: number, payload: unknown): string {
  return ENVELOPE_PREFIX + JSON.stringify({ k: kind, p: payload } satisfies Envelope);
}

/** Encode a binary payload (base64) into an envelope chat text. */
export function encodeBinaryEnvelope(kind: number, data: Uint8Array): string {
  return ENVELOPE_PREFIX + JSON.stringify({ k: kind, b: bytesToBase64(data) } satisfies Envelope);
}

/**
 * Parse a chat text. Returns `null` for plain chat, or the decoded
 * envelope. Malformed envelopes also return `null` (surface as chat).
 */
export function tryDecodeEnvelope(text: string): { kind: number; payload?: unknown; bytes?: Uint8Array } | null {
  if (!text.startsWith(ENVELOPE_PREFIX)) return null;
  let env: Envelope;
  try {
    env = JSON.parse(text.slice(ENVELOPE_PREFIX.length));
  } catch {
    return null;
  }
  if (typeof env?.k !== 'number') return null;
  if (typeof env.b === 'string') {
    try {
      return { kind: env.k, bytes: base64ToBytes(env.b) };
    } catch {
      return null;
    }
  }
  return { kind: env.k, payload: env.p };
}

// ── base64 (browser + Node, dependency-free) ─────────────────────────────

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < B64_CHARS.length; i++) B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const n = bytes.length;
  for (let i = 0; i < n; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < n ? bytes[i + 1] : -1;
    const b2 = i + 2 < n ? bytes[i + 2] : -1;
    out += B64_CHARS[b0 >> 2];
    out += B64_CHARS[((b0 & 3) << 4) | (b1 === -1 ? 0 : b1 >> 4)];
    out += b1 === -1 ? '=' : B64_CHARS[((b1 & 15) << 2) | (b2 === -1 ? 0 : b2 >> 6)];
    out += b2 === -1 ? '=' : B64_CHARS[b2 & 63];
  }
  return out;
}

export function base64ToBytes(text: string): Uint8Array {
  const clean = text.endsWith('==') ? text.slice(0, -2) : text.endsWith('=') ? text.slice(0, -1) : text;
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)];
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)];
    const c2 = i + 2 < clean.length ? B64_LOOKUP[clean.charCodeAt(i + 2)] : 0;
    const c3 = i + 3 < clean.length ? B64_LOOKUP[clean.charCodeAt(i + 3)] : 0;
    out[o++] = (c0 << 2) | (c1 >> 4);
    if (i + 2 < clean.length) out[o++] = ((c1 & 15) << 4) | (c2 >> 2);
    if (i + 3 < clean.length) out[o++] = ((c2 & 3) << 6) | c3;
  }
  return out.slice(0, o);
}
