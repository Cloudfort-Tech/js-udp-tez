/**
 * TezClient state-machine tests against a scripted fake transport that
 * mimics the engine's documented behavior: immediate Ack for reliable
 * client messages, Welcome/RoomJoined replies, sender-excluded relays.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { TezClient } from '../src/client.js';
import type { TezTransport } from '../src/transport.js';
import { F_ALL, TezClientState, type TezMessage } from '../src/types.js';
import { decode, encode, MAX_PACKET } from '../src/wire.js';

class FakeTransport implements TezTransport {
  readonly mtu = MAX_PACKET;
  sent: Array<{ seq: number; msg: TezMessage }> = [];
  closed = false;
  private datagramCb: ((data: Uint8Array, len: number) => void) | null = null;
  private closeCb: ((err?: Error) => void) | null = null;

  async connect(): Promise<void> {}

  send(data: Uint8Array): void {
    const { seq, msg } = decode(data);
    this.sent.push({ seq, msg });
  }

  onDatagram(cb: (data: Uint8Array, len: number) => void): void {
    this.datagramCb = cb;
  }
  onClose(cb: (err?: Error) => void): void {
    this.closeCb = cb;
  }
  close(): void {
    this.closed = true;
  }

  /** Feed a server message to the client. */
  inject(msg: TezMessage, seq: number): void {
    const out = new Uint8Array(MAX_PACKET);
    const len = encode(msg, seq, out);
    this.datagramCb?.(out, len);
  }

  lastSent(): { seq: number; msg: TezMessage } {
    return this.sent[this.sent.length - 1];
  }
}

async function connectedClient(cfg: Record<string, unknown> = {}) {
  const transport = new FakeTransport();
  const client = new TezClient(cfg as never, transport);
  const pending = client.connect();
  await flush(); // let connect() pass its internal await before injecting
  transport.inject({ type: 'welcome', peerId: 7, tickRate: 30 }, 1);
  await pending;
  return { client, transport };
}

/** Yield until the client's async connect() continuation has run. */
function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 5));
}

afterEach(() => {
  // Interval timers are owned by clients; ensure nothing lingers.
});

describe('TezClient handshake', () => {
  it('sends Hello, resolves on Welcome, and acks reliable server packets', async () => {
    const { client, transport } = await connectedClient();
    expect(transport.sent[0].msg.type).toBe('hello');
    expect(transport.sent[0].seq).toBe(0); // Hello is unreliable
    expect(client.peerId).toBe(7);
    expect(client.tickRate).toBe(30);
    expect(client.currentState).toBe(TezClientState.Connected);
    // Welcome arrived with seq 1 → client must have sent a cumulative ack.
    const ack = transport.lastSent();
    expect(ack.msg.type).toBe('ack');
    expect(ack.msg).toMatchObject({ type: 'ack', seq: 1, bitmask: 1 });
    client.disconnect();
  });

  it('auto-joins the configured room after the handshake', async () => {
    const transport = new FakeTransport();
    const client = new TezClient({ room: 'arena' }, transport);
    const pending = client.connect();
    await flush();
    transport.inject({ type: 'welcome', peerId: 1, tickRate: 30 }, 1);
    transport.inject({ type: 'roomJoined', room: 5 }, 2);
    await pending;
    // Wait one macrotask for the auto-join send + reply handling.
    await new Promise((r) => setTimeout(r, 20));
    expect(client.roomId).toBe(5);
    expect(client.roomName).toBe('arena');
    client.disconnect();
  });
});

describe('TezClient rooms', () => {
  it('joinRoom resolves with the engine room id', async () => {
    const { client, transport } = await connectedClient();
    const promise = client.joinRoom('lobby');
    const sent = transport.lastSent();
    expect(sent.msg).toEqual({ type: 'joinRoom', name: 'lobby' });
    expect(sent.seq).not.toBe(0); // reliable
    transport.inject({ type: 'roomJoined', room: 9 }, 2);
    await expect(promise).resolves.toBe(9);
    expect(client.currentState).toBe(TezClientState.JoinedRoom);
    client.disconnect();
  });

  it('leaveRoom resets state and emits leftRoom', async () => {
    const { client, transport } = await connectedClient();
    const p = client.joinRoom('lobby');
    transport.inject({ type: 'roomJoined', room: 9 }, 2);
    await p;
    let left = false;
    client.on('leftRoom', () => (left = true));
    client.leaveRoom();
    expect(left).toBe(true);
    expect(client.currentState).toBe(TezClientState.Connected);
    expect(transport.lastSent().msg.type).toBe('leaveRoom');
    client.disconnect();
  });
});

describe('TezClient sends', () => {
  it('sendInput is unreliable', async () => {
    const { client, transport } = await connectedClient();
    client.sendInput({ x: 1, y: -1 }, 2.5);
    const sent = transport.lastSent();
    expect(sent.seq).toBe(0);
    expect(sent.msg).toEqual({ type: 'input', vel: { x: 1, y: -1 }, facing: 2.5 });
    client.disconnect();
  });

  it('sendData emits a native Custom message (JSON payload)', async () => {
    const { client, transport } = await connectedClient();
    const p = client.joinRoom('lobby');
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    await p;
    client.sendData(17, { move: [2, 3] });
    const sent = transport.lastSent();
    expect(sent.seq).not.toBe(0); // reliable
    expect(sent.msg.type).toBe('custom');
    if (sent.msg.type !== 'custom') return;
    expect(sent.msg.customKind).toBe(17);
    expect(new TextDecoder().decode(sent.msg.data)).toBe('{"move":[2,3]}');
    client.disconnect();
  });

  it('sendBinaryData carries raw bytes in a Custom message', async () => {
    const { client, transport } = await connectedClient();
    const p = client.joinRoom('lobby');
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    await p;
    client.sendBinaryData(3, Uint8Array.of(0xde, 0xad, 0xbe, 0xef));
    const sent = transport.lastSent();
    expect(sent.msg).toMatchObject({ type: 'custom', customKind: 3 });
    client.disconnect();
  });

  it('sendChat rejects NUL-prefixed text (reserved for legacy envelopes)', async () => {
    const { client, transport } = await connectedClient();
    const p = client.joinRoom('lobby');
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    await p;
    const before = transport.sent.length;
    client.sendChat('\u0000t1:{"k":1}');
    expect(transport.sent.length).toBe(before);
    client.sendChat('hello');
    expect(transport.lastSent().msg).toEqual({ type: 'chat', text: 'hello' });
    client.disconnect();
  });

  it('engine Acks clear reliable retransmission state (no resend after ack)', async () => {
    const { client, transport } = await connectedClient({ retransmitIntervalMs: 40 });
    const p = client.joinRoom('lobby');
    const joinSeq = transport.lastSent().seq;
    transport.inject({ type: 'ack', seq: joinSeq, bitmask: 1 }, 0);
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    await p;
    const after = transport.sent.length;
    await new Promise((r) => setTimeout(r, 150)); // several retransmit windows
    expect(transport.sent.length).toBe(after); // nothing was retransmitted
    client.disconnect();
  });

  it('never resends an older room request after a newer one', async () => {
    const { client, transport } = await connectedClient({ retransmitIntervalMs: 40 });
    client.joinRoom('first').catch(() => {});
    client.joinRoom('second').catch(() => {});
    const before = transport.sent.length;
    await new Promise((r) => setTimeout(r, 150));
    const names = transport.sent.slice(before).flatMap((s) => (s.msg.type === 'joinRoom' ? [s.msg.name] : []));
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain('first');
    client.disconnect();
  });
});

describe('TezClient receive path', () => {
  it('relays joined/left/action/chat events', async () => {
    const { client, transport } = await connectedClient();
    const seen: string[] = [];
    client.on('playerJoined', (e) => seen.push(`join:${e.peer}`));
    client.on('playerLeft', (e) => seen.push(`left:${e.peer}:${e.reason}`));
    client.on('action', (e) => seen.push(`action:${e.peer}:${e.kind}:${e.target}`));
    client.on('chat', (e) => seen.push(`chat:${e.peer}:${e.text}`));

    transport.inject({ type: 'event', event: { kind: 'joined', peer: 4, room: 1 } }, 3);
    transport.inject(
      { type: 'event', event: { kind: 'left', peer: 4, room: 1, reason: 1 } },
      4,
    );
    transport.inject(
      { type: 'event', event: { kind: 'action', peer: 2, room: 1, actionKind: 5, target: 3 } },
      5,
    );
    transport.inject({ type: 'event', event: { kind: 'chat', peer: 2, room: 1, text: 'hi' } }, 6);

    expect(seen).toEqual(['join:4', 'left:4:1', 'action:2:5:3', 'chat:2:hi']);
    client.disconnect();
  });

  it('custom events surface as raw, typed data, and binary fallback', async () => {
    const { client, transport } = await connectedClient();
    const customs: unknown[] = [];
    const datas: unknown[] = [];
    const bins: unknown[] = [];
    client.on('custom', (e) => customs.push(e));
    client.on('data', (e) => datas.push(e));
    client.on('binaryData', (e) => bins.push(e));

    const json = new TextEncoder().encode('{"turn":2}');
    transport.inject(
      { type: 'event', event: { kind: 'custom', peer: 9, room: 1, customKind: 4, data: json } },
      3,
    );
    transport.inject(
      {
        type: 'event',
        event: { kind: 'custom', peer: 9, room: 1, customKind: 5, data: Uint8Array.of(0xff, 0xfe) },
      },
      4,
    );

    expect(customs).toHaveLength(2);
    expect(datas).toEqual([{ peer: 9, kind: 4, payload: { turn: 2 } }]);
    expect(bins).toHaveLength(1);
    expect((bins[0] as { peer: number; kind: number; bytes: Uint8Array }).peer).toBe(9);
    client.disconnect();
  });

  it('legacy chat envelopes still decode to data events', async () => {
    const { client, transport } = await connectedClient();
    const datas: unknown[] = [];
    client.on('data', (e) => datas.push(e));
    transport.inject(
      {
        type: 'event',
        event: { kind: 'chat', peer: 2, room: 1, text: '\u0000t1:{"k":8,"p":{"x":1}}' },
      },
      3,
    );
    expect(datas).toEqual([{ peer: 2, kind: 8, payload: { x: 1 } }]);
    client.disconnect();
  });

  it('snapshots drive the world mirror and the local predictor', async () => {
    const { client, transport } = await connectedClient();
    let snapTick = -1;
    client.on('snapshot', (e) => (snapTick = e.tick));

    transport.inject(
      {
        type: 'stateDelta',
        snapshot: {
          tick: 100,
          deltas: [{
            peer: 7,
            mask: F_ALL,
            pos: { x: 3, y: 4 },
            vel: { x: 1, y: 0 },
            facing: 0.25,
            pos3d: { x: 3, y: 0, z: 4 },
            vel3d: { x: 1, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
          }],
        },
      },
      0,
    );

    expect(snapTick).toBe(100);
    const self = client.world.get(7);
    expect(self?.position).toEqual({ x: 3, y: 4 });
    expect(self?.hasFullSnapshot).toBe(true);
    expect(client.predictor.initialized).toBe(true);
    expect(client.predictor.predictedPosition.x).toBeCloseTo(3, 5);
    client.disconnect();
  });

  it('acks a retransmitted reliable packet again but delivers it once', async () => {
    const { client, transport } = await connectedClient();
    let chats = 0;
    client.on('chat', () => chats++);
    const chat: TezMessage = { type: 'event', event: { kind: 'chat', peer: 9, room: 1, text: 'hi' } };
    transport.inject(chat, 2);
    const acksBefore = transport.sent.filter((s) => s.msg.type === 'ack').length;
    transport.inject(chat, 2);
    expect(chats).toBe(1);
    expect(transport.sent.filter((s) => s.msg.type === 'ack').length).toBe(acksBefore + 1);
    transport.inject(chat, 3);
    expect(chats).toBe(2);
    client.disconnect();
  });

  it('restarts the dedupe window with a new session, not with a repeated Welcome', async () => {
    const { client, transport } = await connectedClient();
    let chats = 0;
    client.on('chat', () => chats++);
    const chat: TezMessage = { type: 'event', event: { kind: 'chat', peer: 9, room: 1, text: 'hi' } };
    transport.inject(chat, 2);
    transport.inject({ type: 'welcome', peerId: 7, tickRate: 30 }, 0);
    transport.inject(chat, 2);
    expect(chats).toBe(1);
    transport.inject({ type: 'welcome', peerId: 8, tickRate: 30 }, 0);
    transport.inject(chat, 2);
    expect(chats).toBe(2);
    client.disconnect();
  });

  it('takes over the session of a late Hello and rejoins its room', async () => {
    const { client, transport } = await connectedClient({ room: 'a' });
    const ids: number[] = [];
    client.on('connected', (e) => ids.push(e.peerId));
    const joins = () => transport.sent.filter((s) => s.msg.type === 'joinRoom').length;

    // The JoinRoom sent after the first Welcome is still on its way.
    transport.inject({ type: 'welcome', peerId: 8, tickRate: 30 }, 1);
    expect(client.peerId).toBe(8);
    expect(joins()).toBe(1);
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    expect(client.currentState).toBe(TezClientState.JoinedRoom);

    // It was already answered: the new session is in no room.
    transport.inject({ type: 'welcome', peerId: 9, tickRate: 30 }, 1);
    expect(client.currentState).toBe(TezClientState.Connected);
    expect(joins()).toBe(2);
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    expect(client.roomName).toBe('a');
    expect(ids).toEqual([8, 9]);
    client.disconnect();
  });

  it('waits two round trips before resending on a slow link', async () => {
    const transport = new FakeTransport();
    const client = new TezClient({}, transport);
    const pending = client.connect();
    await new Promise((r) => setTimeout(r, 300)); // the Welcome takes 300 ms
    transport.inject({ type: 'welcome', peerId: 7, tickRate: 30 }, 1);
    await pending;
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    void client.joinRoom('a').catch(() => {});
    const joins = () => transport.sent.filter((s) => s.msg.type === 'joinRoom').length;
    await new Promise((r) => setTimeout(r, 450));
    expect(joins()).toBe(1);
    await new Promise((r) => setTimeout(r, 350));
    expect(joins()).toBe(2);
    client.disconnect();
  });

  it('joinRoom from inside another room rejects when the server never confirms', async () => {
    const { client, transport } = await connectedClient({ room: 'a', joinTimeoutMs: 60, joinAttempts: 2 });
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    const failed: string[] = [];
    client.on('joinFailed', (e) => failed.push(e.name));
    await expect(client.joinRoom('full')).rejects.toThrow(/timed out/);
    expect(failed).toEqual(['full']);
    expect(client.roomName).toBe('a');
    client.disconnect();
  });

  it('joinRoom rejects after disconnect', async () => {
    const { client } = await connectedClient();
    client.disconnect();
    await expect(client.joinRoom('x')).rejects.toThrow(/live connection/);
  });

  it('sends nothing after disconnect', async () => {
    const { client, transport } = await connectedClient();
    transport.inject({ type: 'roomJoined', room: 1 }, 2);
    client.disconnect();
    const n = transport.sent.length;
    client.sendChat('x');
    client.sendInput(1, 0, 0);
    expect(transport.sent.length).toBe(n);
  });

  it('a throwing data listener does not resurface the message as binaryData', async () => {
    const { client, transport } = await connectedClient();
    let binary = 0;
    client.on('data', () => {
      throw new Error('listener bug');
    });
    client.on('binaryData', () => binary++);
    const data = new TextEncoder().encode('{"a":1}');
    expect(() =>
      transport.inject({ type: 'event', event: { kind: 'custom', peer: 9, room: 1, customKind: 1, data } }, 2),
    ).toThrow('listener bug');
    expect(binary).toBe(0);
    client.disconnect();
  });
});
