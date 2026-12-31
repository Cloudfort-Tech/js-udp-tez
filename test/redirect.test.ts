/**
 * RoomRedirect + reconnect/backoff parity tests (vs the Rust driver.rs):
 * transparent redirect hops with transport rebind and auto-rejoin,
 * redirect-loop budgeting, silence-triggered reconnect with exponential
 * attempts, bridge repoint control flow, and counter resets on join.
 */
import { describe, expect, it } from 'vitest';

import { TezClient } from '../src/client.js';
import { applyRepoint, isRepointMessage, type TunnelUdp } from '../src/bridge.js';
import type { TezTransport, TezTransportTarget } from '../src/transport.js';
import { TezClientState, TezDisconnectReason, type TezMessage } from '../src/types.js';
import { decode, encode, MAX_PACKET } from '../src/wire.js';

class FakeTransport implements TezTransport {
  readonly mtu = MAX_PACKET;
  sent: Array<{ seq: number; msg: TezMessage }> = [];
  closed = false;
  connectCount = 0;
  failConnect = false;
  private datagramCb: ((data: Uint8Array, len: number) => void) | null = null;
  private closeCb: ((err?: Error) => void) | null = null;

  async connect(): Promise<void> {
    this.connectCount++;
    if (this.failConnect) throw new Error('dial refused');
    this.closed = false;
  }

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

  inject(msg: TezMessage, seq: number): void {
    const out = new Uint8Array(MAX_PACKET);
    const len = encode(msg, seq, out);
    this.datagramCb?.(out, len);
  }

  lastSent(): { seq: number; msg: TezMessage } {
    return this.sent[this.sent.length - 1];
  }

  sentTypes(): string[] {
    return this.sent.map((s) => s.msg.type);
  }
}

/** WS-tunnel-style fake: raw datagrams + a text control channel. */
class FakeTunnelTransport extends FakeTransport {
  controls: string[] = [];
  sendControl(json: string): void {
    this.controls.push(json);
  }
  injectControl(text: string): void {
    // control frames are app-visible only; not needed by the client here.
  }
}

function flush(ms = 20): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cond: () => boolean, ms = 2000, stepMs = 10): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

type FakeUdp = TunnelUdp & { targets: TezTransportTarget[] };

function makeFakeUdp(): FakeUdp {
  const targets: TezTransportTarget[] = [];
  return {
    mtu: MAX_PACKET,
    targets,
    async connect() {},
    send() {},
    onDatagram() {},
    onClose() {},
    close() {},
    async reopen(target?: TezTransportTarget) {
      targets.push(target ?? { host: '', port: 0, addr: '' });
    },
  };
}

describe('TezClient room redirect', () => {
  it('follows a redirect via createTransport: rebinds, re-handshakes, auto-rejoins', async () => {
    const t1 = new FakeTransport();
    const t2 = new FakeTransport();
    const targets: TezTransportTarget[] = [];
    const redirected: string[] = [];

    const client = new TezClient(
      { room: 'arena', createTransport: (t) => (targets.push(t), t2) },
      t1,
    );
    client.on('redirected', (e) => redirected.push(e.addr));

    const pending = client.connect();
    await flush();
    t1.inject({ type: 'welcome', peerId: 7, tickRate: 30 }, 1);
    t1.inject({ type: 'roomJoined', room: 5 }, 2);
    await pending;
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);

    // Server says the room lives elsewhere.
    t1.inject({ type: 'roomRedirect', addr: '10.0.0.2:9000' }, 3);
    await waitFor(() => t1.closed && t2.sent.length > 0);

    expect(redirected).toEqual(['10.0.0.2:9000']);
    expect(targets).toEqual([{ host: '10.0.0.2', port: 9000, addr: '10.0.0.2:9000' }]);
    expect(t1.closed).toBe(true);
    // Fresh transport: Hello first (full re-handshake from scratch).
    expect(t2.sent[0].msg.type).toBe('hello');
    expect(client.currentState).toBe(TezClientState.Connecting);
    expect(client.peerId).toBe(0); // session reset (driver.rs reset_session)

    // Welcome on the new node triggers the automatic rejoin of 'arena'.
    t2.inject({ type: 'welcome', peerId: 8, tickRate: 30 }, 1);
    await waitFor(() => t2.sentTypes().includes('joinRoom'));
    expect(t2.lastSent().msg).toEqual({ type: 'joinRoom', name: 'arena' });
    t2.inject({ type: 'roomJoined', room: 11 }, 2);
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);
    expect(client.roomId).toBe(11);
    expect(client.peerId).toBe(8);
    client.disconnect();
  });

  it('cuts off redirect loops past maxRedirects with reason RedirectLoop', async () => {
    const t = new FakeTransport();
    const seen: Array<{ ev: string; detail?: string }> = [];
    const client = new TezClient({ maxRedirects: 2 }, t);
    client.on('redirected', () => seen.push({ ev: 'redirected' }));
    client.on('disconnected', (e) => seen.push({ ev: 'disconnected', detail: String(e.reason) }));

    const pending = client.connect();
    await flush();
    t.inject({ type: 'welcome', peerId: 1, tickRate: 30 }, 1);
    await pending;

    for (let hop = 1; hop <= 3; hop++) {
      t.inject({ type: 'roomRedirect', addr: `10.0.0.${hop}:9000` }, 10 + hop);
      await flush();
    }

    expect(seen).toEqual([
      { ev: 'redirected' },
      { ev: 'redirected' },
      { ev: 'disconnected', detail: String(TezDisconnectReason.RedirectLoop) },
    ]);
    expect(client.currentState).toBe(TezClientState.Disconnected);
  });

  it('resets the hop counter after a successful join (no early RedirectLoop)', async () => {
    const t1 = new FakeTransport();
    const hops: string[] = [];
    let disconnected: TezDisconnectReason | null = null;
    const client = new TezClient(
      { room: 'arena', maxRedirects: 2, createTransport: () => t1 }, // reuses the same fake
      t1,
    );
    client.on('redirected', (e) => hops.push(e.addr));
    client.on('disconnected', (e) => (disconnected = e.reason));

    const pending = client.connect();
    await flush();
    t1.inject({ type: 'welcome', peerId: 1, tickRate: 30 }, 1);
    t1.inject({ type: 'roomJoined', room: 5 }, 2);
    await pending;
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);

    // Hop once, then re-land in a room: joins reset the budget.
    t1.inject({ type: 'roomRedirect', addr: '10.0.0.9:9000' }, 3);
    await waitFor(() => t1.sentTypes().filter((x) => x === 'hello').length >= 2);
    t1.inject({ type: 'welcome', peerId: 2, tickRate: 30 }, 1);
    await waitFor(() => t1.sentTypes().filter((x) => x === 'joinRoom').length === 2);
    t1.inject({ type: 'roomJoined', room: 6 }, 2);
    await waitFor(() => client.roomId === 6);

    // Two more redirects fit in the budget; only the third overflows.
    t1.inject({ type: 'roomRedirect', addr: '10.0.1.1:9000' }, 3);
    await flush();
    t1.inject({ type: 'roomRedirect', addr: '10.0.1.2:9000' }, 4);
    await flush();
    expect(disconnected).toBe(null);
    t1.inject({ type: 'roomRedirect', addr: '10.0.1.3:9000' }, 5);
    await waitFor(() => disconnected !== null);
    expect(disconnected).toBe(TezDisconnectReason.RedirectLoop);
    // The over-budget hop ends the session without a `redirected` emit.
    expect(hops).toEqual([
      '10.0.0.9:9000',
      '10.0.1.1:9000',
      '10.0.1.2:9000',
    ]);
  });

  it('asks a redirect-aware bridge to repoint when the transport has a control channel', async () => {
    const tunnel = new FakeTunnelTransport();
    const client = new TezClient({ room: 'arena' }, tunnel);
    const redirected: string[] = [];
    client.on('redirected', (e) => redirected.push(e.addr));

    const pending = client.connect();
    await flush();
    tunnel.inject({ type: 'welcome', peerId: 1, tickRate: 30 }, 1);
    tunnel.inject({ type: 'roomJoined', room: 5 }, 2);
    await pending;
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);

    tunnel.inject({ type: 'roomRedirect', addr: '10.0.0.7:9300' }, 3);
    await waitFor(() => tunnel.sentTypes().filter((x) => x === 'hello').length >= 2);

    // One control frame, exactly the repoint protocol…
    expect(tunnel.controls).toHaveLength(1);
    const msg = JSON.parse(tunnel.controls[0]);
    expect(isRepointMessage(msg)).toBe(true);
    expect(msg).toEqual({ type: 'tez:repoint', addr: '10.0.0.7:9300' });
    // …and the WS leg stayed up (the bridge re-binds its UDP leg below it).
    expect(tunnel.closed).toBe(false);
    expect(tunnel.connectCount).toBe(1);
    expect(redirected).toEqual(['10.0.0.7:9300']);
    expect(client.currentState).toBe(TezClientState.Connecting);

    // Bridge repoint round-trip + rejoin over the same tunnel connection.
    const fakeUdp = makeFakeUdp();
    const replies: unknown[] = [];
    await applyRepoint(fakeUdp, msg.addr, (m) => replies.push(m));
    expect(replies).toEqual([{ type: 'tez:repoint', addr: '10.0.0.7:9300', ok: true }]);
    expect(fakeUdp.targets).toEqual([{ host: '10.0.0.7', port: 9300, addr: '10.0.0.7:9300' }]);

    tunnel.inject({ type: 'welcome', peerId: 3, tickRate: 30 }, 1);
    await waitFor(() => tunnel.sentTypes().includes('joinRoom'));
    expect(tunnel.lastSent().msg).toEqual({ type: 'joinRoom', name: 'arena' });
    tunnel.inject({ type: 'roomJoined', room: 9 }, 2);
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);
    client.disconnect();
  });

  it('falls back to in-place reopen, and disconnects as RedirectUnsupported when impossible', async () => {
    // reopen-capable transport (like UdpTransport)
    const t = new FakeTransport();
    let reopened: TezTransportTarget | undefined;
    (t as TezTransport & { reopen(target?: TezTransportTarget): void }).reopen = (target) => {
      reopened = target;
    };
    const client = new TezClient({ room: 'x' }, t);
    const pending = client.connect();
    await flush();
    t.inject({ type: 'welcome', peerId: 1, tickRate: 30 }, 1);
    t.inject({ type: 'roomJoined', room: 2 }, 2);
    await pending;
    t.inject({ type: 'roomRedirect', addr: '[::1]:9100' }, 3);
    await waitFor(() => reopened !== undefined);
    expect(reopened).toEqual({ host: '::1', port: 9100, addr: '[::1]:9100' });
    await waitFor(() => t.sentTypes().filter((x) => x === 'hello').length >= 2);
    client.disconnect();

    // unparsable addr → unsupported
    const t2 = new FakeTransport();
    const client2 = new TezClient({}, t2);
    const p2 = client2.connect();
    await flush();
    t2.inject({ type: 'welcome', peerId: 1, tickRate: 30 }, 1);
    await p2;
    let reason: TezDisconnectReason | null = null;
    client2.on('disconnected', (e) => (reason = e.reason));
    t2.inject({ type: 'roomRedirect', addr: 'not-an-addr' }, 2);
    await waitFor(() => reason !== null);
    expect(reason).toBe(TezDisconnectReason.RedirectUnsupported);
  });
});

describe('TezClient reconnect', () => {
  it('reconnects after server silence with backoff, re-handshakes and rejoins', async () => {
    const t = new FakeTransport();
    const attempts: number[] = [];
    let disconnected: TezDisconnectReason | null = null;
    const client = new TezClient(
      { room: 'lobby', serverSilenceTimeoutMs: 60, reconnectDelayMs: 0, reconnectMax: 3 },
      t,
    );
    client.on('reconnecting', (e) => attempts.push(e.attempt));
    client.on('disconnected', (e) => (disconnected = e.reason));

    const pending = client.connect();
    await flush();
    t.inject({ type: 'welcome', peerId: 7, tickRate: 30 }, 1);
    t.inject({ type: 'roomJoined', room: 5 }, 2);
    await pending;
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);

    // Server goes quiet.
    await waitFor(() => attempts.length >= 1);
    expect(client.currentState).toBe(TezClientState.Reconnecting);
    expect(attempts).toEqual([1]);
    expect(disconnected).toBe(null); // silence alone is not a final disconnect

    await waitFor(() => t.sentTypes().filter((x) => x === 'hello').length >= 2);
    expect(client.currentState).toBe(TezClientState.Connecting);

    t.inject({ type: 'welcome', peerId: 9, tickRate: 30 }, 1);
    await waitFor(() => t.sentTypes().includes('joinRoom'));
    expect(t.lastSent().msg).toEqual({ type: 'joinRoom', name: 'lobby' });
    t.inject({ type: 'roomJoined', room: 12 }, 2);
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);
    expect(client.roomId).toBe(12);
    expect(client.peerId).toBe(9);
    client.disconnect();
  });

  it('emits reconnecting per attempt and gives up with ReconnectFailed when budget exhausted', async () => {
    const t = new FakeTransport();
    const attempts: number[] = [];
    let disconnected: TezDisconnectReason | null = null;
    const client = new TezClient(
      { room: 'lobby', serverSilenceTimeoutMs: 60, reconnectDelayMs: 0, reconnectMax: 2 },
      t,
    );
    client.on('reconnecting', (e) => attempts.push(e.attempt));
    client.on('disconnected', (e) => (disconnected = e.reason));

    const pending = client.connect();
    await flush();
    t.inject({ type: 'welcome', peerId: 7, tickRate: 30 }, 1);
    t.inject({ type: 'roomJoined', room: 5 }, 2);
    await pending;
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);

    t.failConnect = true; // every re-dial from now on is refused
    await waitFor(() => disconnected !== null);
    expect(attempts).toEqual([1, 2]);
    expect(disconnected).toBe(TezDisconnectReason.ReconnectFailed);
    expect(client.currentState).toBe(TezClientState.Disconnected);
  });

  it('spends the whole attempt budget when the server stays silent after a re-open', async () => {
    const t = new FakeTransport();
    const client = new TezClient(
      { serverSilenceTimeoutMs: 60, handshakeTimeoutMs: 60, helloRetryMs: 20, reconnectMax: 3, reconnectDelayMs: 5 },
      t,
    );
    const attempts: number[] = [];
    let reason: TezDisconnectReason | null = null;
    client.on('reconnecting', (e) => attempts.push(e.attempt));
    client.on('disconnected', (e) => (reason = e.reason));
    const pending = client.connect();
    await flush();
    t.inject({ type: 'welcome', peerId: 7, tickRate: 30 }, 0);
    await pending;
    await waitFor(() => reason !== null, 4000);
    expect(attempts).toEqual([1, 2, 3]);
    expect(reason).toBe(TezDisconnectReason.ReconnectFailed);
  });

  it('reconnects on transport close while joined, and skips reconnect when reconnectMax=0', async () => {
    const t = new FakeTransport();
    const attempts: number[] = [];
    const client = new TezClient(
      { room: 'lobby', reconnectDelayMs: 0, reconnectMax: 2 },
      t,
    );
    client.on('reconnecting', (e) => attempts.push(e.attempt));
    const pending = client.connect();
    await flush();
    t.inject({ type: 'welcome', peerId: 7, tickRate: 30 }, 1);
    t.inject({ type: 'roomJoined', room: 5 }, 2);
    await pending;
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);

    // Simulate the transport raising its fatal close callback.
    (t as unknown as { closeCb: (e?: Error) => void }).closeCb?.(new Error('socket died'));
    expect(attempts).toEqual([1]);
    expect(client.currentState).toBe(TezClientState.Reconnecting);
    await waitFor(() => t.sentTypes().filter((x) => x === 'hello').length >= 2);
    t.inject({ type: 'welcome', peerId: 1, tickRate: 30 }, 1);
    t.inject({ type: 'roomJoined', room: 5 }, 2);
    await waitFor(() => client.currentState === TezClientState.JoinedRoom);
    client.disconnect();

    // reconnectMax: 0 keeps the pre-0.1.13 behavior: silence is fatal.
    const t2 = new FakeTransport();
    const client2 = new TezClient(
      { serverSilenceTimeoutMs: 40, reconnectMax: 0, pingIntervalMs: 100_000 },
      t2,
    );
    let reason: TezDisconnectReason | null = null;
    client2.on('disconnected', (e) => (reason = e.reason));
    const p2 = client2.connect();
    await flush();
    t2.inject({ type: 'welcome', peerId: 2, tickRate: 30 }, 1);
    await p2;
    await waitFor(() => reason !== null);
    expect(reason).toBe(TezDisconnectReason.ServerSilence);
  });
});

describe('TezBridge repoint handling', () => {
  it('re-binds the UDP leg and answers ok on the control channel', async () => {
    const udp = makeFakeUdp();
    const replies: unknown[] = [];
    const ok = await applyRepoint(udp, '10.1.2.3:9400', (m) => replies.push(m));
    expect(ok).toBe(true);
    expect(udp.targets).toEqual([{ host: '10.1.2.3', port: 9400, addr: '10.1.2.3:9400' }]);
    expect(replies).toEqual([{ type: 'tez:repoint', addr: '10.1.2.3:9400', ok: true }]);
  });

  it('rejects bad addrs and transports without reopen support', async () => {
    const udp = makeFakeUdp();
    const replies: unknown[] = [];
    expect(await applyRepoint(udp, 'garbage!', (m) => replies.push(m))).toBe(false);
    expect(replies).toEqual([{ type: 'tez:repoint', addr: 'garbage!', ok: false, error: 'bad_addr' }]);
    expect(udp.targets).toHaveLength(0);

    const noReopen: TunnelUdp = {
      mtu: MAX_PACKET,
      async connect() {},
      send() {},
      onDatagram() {},
      onClose() {},
      close() {},
    };
    const replies2: unknown[] = [];
    expect(await applyRepoint(noReopen, '10.0.0.1:9000', (m) => replies2.push(m))).toBe(false);
    expect(replies2[0]).toMatchObject({ ok: false, error: 'unsupported' });
  });

  it('reports a failing re-dial as an unsuccessful repoint', async () => {
    const udp: TunnelUdp = {
      ...makeFakeUdp(),
      reopen: async () => {
        throw new Error('engine unreachable');
      },
    };
    const replies: Array<{ ok: boolean; error?: string }> = [];
    const ok = await applyRepoint(udp, '10.0.0.1:9000', (m) => replies.push(m));
    expect(ok).toBe(false);
    expect(replies[0]).toMatchObject({ ok: false, error: 'engine unreachable' });
  });

  it('isRepointMessage only accepts the namespaced control type', () => {
    expect(isRepointMessage({ type: 'tez:repoint', addr: 'h:1' })).toBe(true);
    expect(isRepointMessage({ type: 'repoint', addr: 'h:1' })).toBe(false);
    expect(isRepointMessage({ type: 'tez:repoint' })).toBe(false);
    expect(isRepointMessage(null)).toBe(false);
  });
});
