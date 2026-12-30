/**
 * TezBridge over real sockets: tunnel relay, and the repoint policy that
 * keeps the bridge from being an open UDP relay.
 */
import { createSocket, type Socket } from 'node:dgram';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { TezBridge, type TezBridgeOptions } from '../src/bridge.js';
import { UdpTransport } from '../src/transports/udp.js';
import type { TezMessage } from '../src/types.js';
import { encode, MAX_PACKET } from '../src/wire.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface Udp {
  socket: Socket;
  port: number;
  got: string[];
  lastPort: () => number;
}

async function udpServer(): Promise<Udp> {
  const socket = createSocket('udp4');
  const got: string[] = [];
  let last = 0;
  socket.on('message', (m, r) => {
    got.push(m.toString());
    last = r.port;
  });
  await new Promise<void>((r) => socket.bind(0, '127.0.0.1', r));
  cleanup.push(() => socket.close());
  return { socket, port: socket.address().port, got, lastPort: () => last };
}

async function bridgeTo(engine: Udp, extra: Partial<TezBridgeOptions> = {}) {
  const bridge = new TezBridge({
    host: '127.0.0.1',
    port: engine.port,
    standalonePort: 0,
    standaloneHost: '127.0.0.1',
    ...extra,
  });
  await bridge.started();
  cleanup.push(() => bridge.close());
  const { port } = (bridge as unknown as { wss: { address(): AddressInfo } }).wss.address();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/tez`);
  const replies: Array<{ ok: boolean; error?: string }> = [];
  let binary = 0;
  ws.on('message', (data, isBinary) => {
    if (isBinary) binary++;
    else replies.push(JSON.parse(data.toString()));
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  cleanup.push(() => ws.close());
  const repoint = (port: number) =>
    ws.send(JSON.stringify({ type: 'tez:repoint', addr: `127.0.0.1:${port}` }));
  return { ws, replies, repoint, binaryCount: () => binary };
}

function datagram(msg: TezMessage): Uint8Array {
  const out = new Uint8Array(MAX_PACKET);
  return out.slice(0, encode(msg, 0, out));
}

async function until(cond: () => boolean): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 2000) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('TezBridge repoint policy', () => {
  it('relays the very first frame and refuses a target the engine never announced', async () => {
    const engine = await udpServer();
    const victim = await udpServer();
    const t = await bridgeTo(engine);
    t.ws.send(Buffer.from('first'));
    t.repoint(victim.port);
    await until(() => t.replies.length === 1);
    expect(t.replies[0]).toMatchObject({ ok: false, error: 'forbidden' });
    t.ws.send(Buffer.from('second'));
    await until(() => engine.got.length === 2);
    expect(engine.got).toEqual(['first', 'second']);
    expect(victim.got).toEqual([]);
  });

  it('follows a RoomRedirect the engine sent to this connection', async () => {
    const engine = await udpServer();
    const next = await udpServer();
    const t = await bridgeTo(engine);
    t.ws.send(Buffer.from('hello'));
    await until(() => engine.got.length === 1);
    engine.socket.send(
      datagram({ type: 'roomRedirect', addr: `127.0.0.1:${next.port}` }),
      engine.lastPort(),
      '127.0.0.1',
    );
    await until(() => t.binaryCount() === 1);
    t.repoint(next.port);
    await until(() => t.replies.length === 1);
    expect(t.replies[0].ok).toBe(true);
    t.ws.send(Buffer.from('moved'));
    await until(() => next.got.length === 1);
    expect(next.got).toEqual(['moved']);
  });

  it('honors allowedTargets', async () => {
    const engine = await udpServer();
    const node = await udpServer();
    const t = await bridgeTo(engine, { allowedTargets: [`127.0.0.1:${node.port}`] });
    t.repoint(node.port);
    await until(() => t.replies.length === 1);
    expect(t.replies[0].ok).toBe(true);
  });

  it('started() rejects when the port is taken', async () => {
    const engine = await udpServer();
    const t = await bridgeTo(engine);
    const port = Number(new URL(t.ws.url).port);
    const second = new TezBridge({
      host: '127.0.0.1', port: engine.port, standalonePort: port, standaloneHost: '127.0.0.1',
    });
    await expect(second.started()).rejects.toThrow(/EADDRINUSE/);
  });
});

describe('UdpTransport', () => {
  it('drops datagrams that do not come from the server', async () => {
    const server = await udpServer();
    const stranger = await udpServer();
    const transport = new UdpTransport({ host: '127.0.0.1', port: server.port });
    const got: string[] = [];
    transport.onDatagram((d, n) => got.push(Buffer.from(d.subarray(0, n)).toString()));
    await transport.connect();
    cleanup.push(() => transport.close());
    transport.send(Buffer.from('hi'));
    await until(() => server.got.length === 1);
    stranger.socket.send('spoofed', server.lastPort(), '127.0.0.1');
    await new Promise((r) => setTimeout(r, 50));
    server.socket.send('genuine', server.lastPort(), '127.0.0.1');
    await until(() => got.length > 0);
    expect(got).toEqual(['genuine']);
  });

  it('survives the server port being closed', async () => {
    const server = await udpServer();
    const transport = new UdpTransport({ host: '127.0.0.1', port: 1 });
    let closed = false;
    transport.onClose(() => (closed = true));
    await transport.connect();
    cleanup.push(() => transport.close());
    transport.send(Buffer.from('a'));
    await new Promise((r) => setTimeout(r, 50));
    transport.send(Buffer.from('b'));
    await new Promise((r) => setTimeout(r, 50));
    expect(closed).toBe(false);
    await transport.reopen({ host: '127.0.0.1', port: server.port, addr: '' });
    transport.send(Buffer.from('c'));
    await until(() => server.got.length === 1);
  });
});
