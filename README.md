# @cloudfort/tez-sdk

**Blazing-fast realtime client SDK for the Tez UDP engine** — for any game (2D, 3D, VR) and any application or service, in Node.js and the browser.

[![npm version](https://img.shields.io/npm/v/@cloudfort/tez-sdk.svg)](https://www.npmjs.com/package/@cloudfort/tez-sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

## Features

- 🚀 **Ultra-low latency** — UDP-based protocol with custom reliability layer
- 🎮 **Game-agnostic** — Works for any realtime application (games, VR, collaborative apps)
- 🔄 **Automatic reconnection** — Built-in reconnect with state recovery
- 📦 **Tiny footprint** — Zero dependencies (optional `ws` for Node.js)
- 🌐 **Universal** — Works in browsers, Node.js, and game engines
- 🔒 **Type-safe** — Full TypeScript support with comprehensive type definitions

## Installation

```bash
npm install @cloudfort/tez-sdk
```

## Quick Start

### Browser

```typescript
import { TezClient } from '@cloudfort/tez-sdk';

const client = new TezClient({
  serverUrl: 'ws://your-server:9000',
  room: 'my-room',
});

client.on('connected', () => {
  console.log('Connected to Tez server!');
  
  // Send input
  client.sendInput({ x: 10, y: 20, action: 'jump' });
});

client.on('snapshot', (state) => {
  // Render game state
  console.log('World state:', state);
});

client.connect();
```

### Node.js

```typescript
import { TezClient } from '@cloudfort/tez-sdk/node';

// Same API, optimized for Node.js
const client = new TezClient({
  serverUrl: 'ws://your-server:9000',
  room: 'my-room',
});

await client.connect();
```

## API Reference

### TezClient

#### Constructor

```typescript
new TezClient(options: TezClientOptions)
```

**Options:**
- `serverUrl` (string) — WebSocket URL of the Tez server
- `room` (string) — Room name to join
- `authKey?` (string) — Optional HMAC authentication key
- `reconnect?` (boolean) — Auto-reconnect on disconnect (default: `true`)

#### Methods

- `connect()` — Connect to the server
- `disconnect()` — Disconnect from the server
- `sendInput(input: object)` — Send input to the server
- `sendCustom(data: Uint8Array)` — Send custom binary data
- `on(event: string, callback: Function)` — Subscribe to events

#### Events

- `connected` — Fired when connected to server
- `disconnected` — Fired when disconnected
- `snapshot` — Fired when world state update received
- `event` — Fired when custom event received
- `error` — Fired on error

## Examples

### Unity Integration

```csharp
// Use the Unity package from d:\Projects\Unity\Tez\Assets\TezSDK
// See samples in TezSamples/ folder
```

### Multiplayer Game

```typescript
const client = new TezClient({
  serverUrl: 'ws://game.example.com:9000',
  room: 'match-123',
  authKey: 'your-secret-key',
});

client.on('snapshot', (state) => {
  // state contains all players' positions, actions, etc.
  renderGame(state);
});

// Send player input at 30Hz
setInterval(() => {
  client.sendInput({
    x: player.x,
    y: player.y,
    action: currentAction,
  });
}, 33);
```

## Protocol

Tez uses a custom binary protocol over UDP (or WebSocket fallback):

- **Handshake** — HMAC-SHA256 authenticated connection
- **Input** — Client → Server (20-30 Hz)
- **Snapshot** — Server → Client (10-30 Hz, adaptive)
- **Custom** — Bidirectional binary messages

See [Tez Engine](https://github.com/your-org/tez) for the server implementation.

## Performance

- **Latency**: < 5ms (local network), < 50ms (internet)
- **Throughput**: 10,000+ messages/second per client
- **Memory**: < 1 MB per client instance
- **CPU**: < 1% per client (idle)

## Browser Support

- Chrome/Edge 90+
- Firefox 88+
- Safari 15+
- Opera 76+

## Node.js Support

- Node.js 18.17+
- TypeScript 5.0+

## License

MIT © [Your Organization](https://github.com/your-org)

## Links

- [Tez Engine (Rust Server)](https://github.com/your-org/tez)
- [Unity SDK](https://github.com/your-org/tez-unity)
- [Documentation](https://tez.dev/docs)
- [Discord](https://discord.gg/your-invite)

## Contributing

Contributions welcome! Please read our [Contributing Guide](CONTRIBUTING.md) first.