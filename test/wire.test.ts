/**
 * Wire codec conformance — vectors captured from the Rust engine's own
 * `wire-vectors` example (`cargo run -p tez-core --example wire-vectors`).
 * If any of these fails, the JS SDK has drifted from the engine.
 */
import { describe, expect, it } from 'vitest';

import { decode, encode, HEADER_LEN, isAcked, MAX_PACKET } from '../src/wire.js';
import { LeaveReason, TezDecodeError } from '../src/types.js';

const hex = (s: string) =>
  Uint8Array.from(
    s
      .replace(/[^0-9a-f]/gi, '')
      .match(/../g)!
      .map((b) => parseInt(b, 16)),
  );

const buf = () => new Uint8Array(MAX_PACKET);

/** Rust vector strings (byte lists) as emitted by the wire-vectors example. */
const V = {
  hello: 'e2 07 01 00 00 00 00 00 0e 00 75 6e 69 74 79 2d 74 6f 6b 65 6e 2d 34 38',
  welcome: 'e2 07 01 01 01 00 00 00 07 00 00 00 1e',
  joinRoom: 'e2 07 01 02 01 00 00 00 05 00 6c 6f 62 62 79',
  roomJoined: 'e2 07 01 03 02 00 00 00 03 00 00 00',
  leaveRoom: 'e2 07 01 04 03 00 00 00',
  input: 'e2 07 01 05 00 00 00 00 00 00 c0 3f 00 00 10 c0 00 00 e0 3f',
  action: 'e2 07 01 06 04 00 00 00 09 00 0c 00 00 00',
  chat: 'e2 07 01 0c 05 00 00 00 05 00 67 67 20 77 70',
  custom: 'e2 07 01 0d 0b 00 00 00 4d 00 04 00 01 02 03 ff',
  stateDelta:
    'e2 07 01 07 00 00 00 00 00 04 00 00 03 00 01 00 00 00 07 00 00 40 41 00 00 80 40 00 00 00 00 00 00 00 00 00 00 00 3f 02 00 00 00 02 00 00 00 00 00 00 80 3f 03 00 00 00 05 00 00 08 c1 00 00 50 40 db 0f c9 40',
  evJoined: 'e2 07 01 08 06 00 00 00 00 01 00 00 00 02 00 00 00',
  evLeft: 'e2 07 01 08 07 00 00 00 01 01 00 00 00 02 00 00 00 01',
  evAction: 'e2 07 01 08 08 00 00 00 02 01 00 00 00 02 00 00 00 05 00 03 00 00 00',
  evChat: 'e2 07 01 08 09 00 00 00 03 01 00 00 00 02 00 00 00 0d 00 68 c3 a9 6c 6c 6f 20 77 c3 b6 72 6c 64',
  evCustom: 'e2 07 01 08 0a 00 00 00 04 01 00 00 00 02 00 00 00 4d 00 04 00 01 02 03 ff',
  ping: 'e2 07 01 09 00 00 00 00 ff ff ff ff ff ff ff ff',
  pong: 'e2 07 01 0a 00 00 00 00 00 00 00 00 00 00 00 00',
  ack: 'e2 07 01 0b 00 00 00 00 63 00 00 00 0b 00 00 00',
};

describe('encode: bit-exact against Rust vectors', () => {
  const cases: Array<[string, Uint8Array, Parameters<typeof encode>[0], number]> = [
    ['hello', hex(V.hello), { type: 'hello', token: new TextEncoder().encode('unity-token-48') }, 0],
    ['welcome', hex(V.welcome), { type: 'welcome', peerId: 7, tickRate: 30 }, 1],
    ['joinRoom', hex(V.joinRoom), { type: 'joinRoom', name: 'lobby' }, 1],
    ['roomJoined', hex(V.roomJoined), { type: 'roomJoined', room: 3 }, 2],
    ['leaveRoom', hex(V.leaveRoom), { type: 'leaveRoom' }, 3],
    ['input', hex(V.input), { type: 'input', vel: { x: 1.5, y: -2.25 }, facing: 1.75 }, 0],
    ['action', hex(V.action), { type: 'action', actionKind: 9, target: 12 }, 4],
    ['chat', hex(V.chat), { type: 'chat', text: 'gg wp' }, 5],
    ['custom', hex(V.custom), { type: 'custom', customKind: 77, data: Uint8Array.of(1, 2, 3, 0xff) }, 11],
    [
      'stateDelta',
      hex(V.stateDelta),
      {
        type: 'stateDelta',
        snapshot: {
          tick: 1024,
          deltas: [
            { peer: 1, mask: 0b111, pos: { x: 12, y: 4 }, vel: { x: 0, y: 0 }, facing: 0.5 },
            { peer: 2, mask: 0b010, vel: { x: 0, y: 1 } },
            { peer: 3, mask: 0b101, pos: { x: -8.5, y: 3.25 }, facing: Math.PI * 2 },
          ],
        },
      },
      0,
    ],
    [
      'event joined',
      hex(V.evJoined),
      { type: 'event', event: { kind: 'joined', peer: 1, room: 2 } },
      6,
    ],
    [
      'event left',
      hex(V.evLeft),
      { type: 'event', event: { kind: 'left', peer: 1, room: 2, reason: LeaveReason.Timeout } },
      7,
    ],
    [
      'event action',
      hex(V.evAction),
      { type: 'event', event: { kind: 'action', peer: 1, room: 2, actionKind: 5, target: 3 } },
      8,
    ],
    [
      'event chat',
      hex(V.evChat),
      { type: 'event', event: { kind: 'chat', peer: 1, room: 2, text: 'héllo wörld' } },
      9,
    ],
    [
      'event custom',
      hex(V.evCustom),
      {
        type: 'event',
        event: { kind: 'custom', peer: 1, room: 2, customKind: 77, data: Uint8Array.of(1, 2, 3, 0xff) },
      },
      10,
    ],
    ['ping', hex(V.ping), { type: 'ping', token: BigInt('0xffffffffffffffff') }, 0],
    ['pong', hex(V.pong), { type: 'pong', token: 0n }, 0],
    ['ack', hex(V.ack), { type: 'ack', seq: 99, bitmask: 0b1011 }, 0],
  ];

  for (const [name, expected, msg, seq] of cases) {
    it(name, () => {
      const out = buf();
      const len = encode(msg, seq, out);
      expect(Array.from(out.subarray(0, len))).toEqual(Array.from(expected));
    });
  }
});

describe('decode: bit-exact against Rust vectors', () => {
  it('round-trips every vector through decode', () => {
    for (const bytes of Object.values(V)) {
      const { seq, msg } = decode(hex(bytes));
      expect(seq).toBeGreaterThanOrEqual(0);
      // Re-encode the decoded message: must produce identical bytes.
      const out = buf();
      const len = encode(msg, seq, out);
      expect(Array.from(out.subarray(0, len))).toEqual(Array.from(hex(bytes)));
    }
  });

  it('decodes the custom message fields', () => {
    const { seq, msg } = decode(hex(V.custom));
    expect(seq).toBe(11);
    expect(msg).toEqual({ type: 'custom', customKind: 77, data: Uint8Array.of(1, 2, 3, 0xff) });
  });

  it('decodes the custom event with sender peer', () => {
    const { msg } = decode(hex(V.evCustom));
    expect(msg.type).toBe('event');
    if (msg.type !== 'event') return;
    expect(msg.event).toEqual({
      kind: 'custom',
      peer: 1,
      room: 2,
      customKind: 77,
      data: Uint8Array.of(1, 2, 3, 0xff),
    });
  });

  it('decodes delta masks exactly', () => {
    const { msg } = decode(hex(V.stateDelta));
    expect(msg.type).toBe('stateDelta');
    if (msg.type !== 'stateDelta') return;
    const snap = msg.snapshot;
    expect(snap.tick).toBe(1024);
    expect(snap.deltas).toHaveLength(3);
    expect(snap.deltas[0]).toEqual({ peer: 1, mask: 7, pos: { x: 12, y: 4 }, vel: { x: 0, y: 0 }, facing: 0.5 });
    expect(snap.deltas[1]).toEqual({ peer: 2, mask: 2, vel: { x: 0, y: 1 } });
    expect(snap.deltas[2].peer).toBe(3);
    expect(snap.deltas[2].mask).toBe(5);
    expect(snap.deltas[2].pos).toEqual({ x: -8.5, y: 3.25 });
    expect(snap.deltas[2].facing).toBeCloseTo(Math.PI * 2, 5);
  });
});

describe('decode: error parity with the Rust codec', () => {
  const expectCode = (bytes: Uint8Array, code: string) => {
    try {
      decode(bytes);
      throw new Error('expected TezDecodeError');
    } catch (e) {
      expect(e).toBeInstanceOf(TezDecodeError);
      expect((e as TezDecodeError).code).toBe(code);
    }
  };

  it('TooShort', () => expectCode(hex('e2 07 01 00'), 'TooShort'));
  it('BadMagic', () => expectCode(hex(V.hello).map((b, i) => (i === 0 ? 0x00 : b)), 'BadMagic'));
  it('UnsupportedVersion', () => expectCode(hex(V.hello).map((b, i) => (i === 2 ? 9 : b)), 'UnsupportedVersion'));
  it('UnknownMessageType', () => expectCode(hex(V.hello).map((b, i) => (i === 3 ? 99 : b)), 'UnknownMessageType'));
  it('UnknownEventKind', () =>
    expectCode(hex(V.evJoined).map((b, i) => (i === HEADER_LEN ? 42 : b)), 'UnknownEventKind'));
  it('Truncated payload', () => expectCode(hex(V.chat).slice(0, hex(V.chat).length - 2), 'Truncated'));
  it('TrailingBytes', () => {
    const full = hex(V.leaveRoom);
    const padded = new Uint8Array(full.length + 1);
    padded.set(full);
    expectCode(padded, 'TrailingBytes');
  });
  it('InvalidUtf8', () => {
    // Chat with length 2 containing an orphan continuation byte.
    expectCode(hex('e2 07 01 0c 00 00 00 00 02 00 c3 28'), 'InvalidUtf8');
  });
  it('delta mask outside F_ALL is rejected', () => {
    // One delta with mask 0b1000.
    expectCode(hex('e2 07 01 07 00 00 00 00 00 00 00 00 01 00 00 00 00 00 08'), 'UnknownMessageType');
  });
});

describe('isAcked: cumulative bitmask semantics', () => {
  it('matches the Rust is_acked truth table', () => {
    expect(isAcked(99, 0b1011, 99)).toBe(true);
    expect(isAcked(99, 0b1011, 98)).toBe(true);
    expect(isAcked(99, 0b1011, 97)).toBe(false);
    expect(isAcked(99, 0b1011, 96)).toBe(true);
    expect(isAcked(99, 0b1011, 95)).toBe(false);
    // Outside the 32-wide window.
    expect(isAcked(99, 0xffffffff, 99 - 32)).toBe(false);
    expect(isAcked(99, 0xffffffff, 99 - 31)).toBe(true);
    // Zero bitmask acks nothing (per Rust: bitmask == 0 → false).
    expect(isAcked(5, 0, 5)).toBe(false);
    // Wrapping arithmetic: seq 0xffffffff sits at bit 1 of ackSeq 0.
    expect(isAcked(0, 0b11, 0xffffffff)).toBe(true);
    expect(isAcked(0, 0b01, 0xffffffff)).toBe(false);
  });
});
