import { describe, expect, it } from 'vitest';
import { createTezClient } from '../src/node.js';
import { UdpTransport } from '../src/transports/udp.js';
import { WebSocketTunnelTransport } from '../src/transports/websocket.js';
import type { TezTransport } from '../src/transport.js';

describe('createTezClient protocol switch', () => {
  it('defaults to raw UDP', () => {
    const client = createTezClient({ host: '127.0.0.1', port: 9000 });
    expect(client['transport']).toBeInstanceOf(UdpTransport);
  });

  it('protocol "ws" uses the WebSocket tunnel transport', () => {
    const client = createTezClient(
      { host: 'tez.cloudfort.ir', port: 9000 },
      { protocol: 'ws' },
    );
    const transport = client['transport'] as WebSocketTunnelTransport;
    expect(transport).toBeInstanceOf(WebSocketTunnelTransport);
    const url = (transport as unknown as { options: { url: string } }).options.url;
    expect(url).toBe('ws://tez.cloudfort.ir:9000/tez');
  });

  it('protocol "ws" honors an explicit bridgeUrl', () => {
    const client = createTezClient(
      { host: 'x', port: 9000 },
      { protocol: 'ws', bridgeUrl: 'wss://tez.cloudfort.ir/tez' },
    );
    const transport = client['transport'] as unknown as { options: { url: string } };
    expect(transport.options.url).toBe('wss://tez.cloudfort.ir/tez');
  });

  it('an injected transport still wins over config protocol', async () => {
    // TezClient accepts the transport directly; createTezClient only builds one.
    const fake: TezTransport = {
      connect: async () => {},
      send: () => {},
      onDatagram: () => {},
      onClose: () => {},
      close: () => {},
      mtu: 1400,
    };
    const { TezClient } = await import('../src/client.js');
    const client = new TezClient({ protocol: 'ws' }, fake);
    expect(client['transport']).toBe(fake);
  });
});
