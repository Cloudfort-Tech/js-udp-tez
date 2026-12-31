# @cloudfort/tez-sdk

**Blazing-fast realtime client SDK for the Tez UDP engine** — for any game (2D, 3D, VR) and any application or service, in Node.js and the browser.

[![npm version](https://img.shields.io/npm/v/@cloudfort/tez-sdk.svg)](https://www.npmjs.com/package/@cloudfort/tez-sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

## Features

- 🚀 **Ultra-low latency** — UDP-based protocol with custom reliability layer
- 🎮 **Game-agnostic** — Works for any realtime application (games, VR, collaborative apps)
- 🔄 **Automatic recovery** — Transparent room redirects and reconnect with exponential backoff + re-handshake
- 📦 **Tiny footprint** — Zero dependencies (optional `ws` for Node.js)
- 🌐 **Universal** — Works in browsers, Node.js, and game engines
- 🔒 **Type-safe** — Full TypeScript support with comprehensive type definitions
- 📡 **Channel pub/sub** — Pusher-compatible WebSocket channels (public, private, presence)

## Installation

```bash
npm install @cloudfort/tez-sdk
```

## Quick Start

### Browser (UDP Engine)

```typescript
import { TezClient, WebSocketTunnelTransport } from '@cloudfort/tez-sdk';

// Browsers reach the UDP engine through a TezBridge tunnel (see @cloudfort/tez-sdk/node).
const transport = new WebSocketTunnelTransport({ url: 'wss://game.example/tez' });
const client = new TezClient({ room: 'my-room' }, transport);

// Can fire again with a new peerId (reconnect, redirect, slow handshake).
client.on('connected', ({ peerId, tickRate }) => {
  console.log('Connected to Tez server!', peerId, tickRate);
});

client.on('snapshot', ({ tick, deltas }) => {
  renderGame(client.world);
});

await client.connect(); // auto-joins 'my-room' after the handshake
client.sendInput({ x: 10, y: 20 }, 0); // velocity + facing
```

### Node.js

```typescript
import { createTezClient } from '@cloudfort/tez-sdk/node';

const client = createTezClient({ host: '127.0.0.1', port: 9210 }, { room: 'my-room' });
const { peerId } = await client.connect();
```

### Channels (WebSocket Pub/Sub)

```typescript
import { TezChannelsClient } from '@cloudfort/tez-sdk/channels';

const client = new TezChannelsClient({
  url: 'https://tez.example',
  apiKey: 'app-key',
  // Absolute URL required outside a browser page; see Channel authorization.
  authEndpoint: 'https://app.example/broadcasting/auth',
});

// Public channel
const chat = client.subscribe('chat.lobby');
chat.listen('App\\Events\\MessageSent', e => console.log(e));

// Presence channel (needs a signed grant; see Channel authorization)
const room = client.presenceChannel('room.1');
room.here(members => console.log('online:', members));
room.joining(m => console.log('joined:', m));
room.leaving(m => console.log('left:', m));
```

## Uplink

Channels are **downlink-only**: the WebSocket protocol carries `subscribe`,
`unsubscribe`, `ping`/`pong` and server-pushed `event` frames, and nothing else.
`sendEvent()` writes its frame and returns `true` only for that write — the
server answers `invalid_request`, the SDK reports `unsupported` on the channel
and stops writing further event frames, so every later call returns `false`.
A server that really does relay client events never sends that refusal, so the
same call keeps working there. Choose the uplink that fits the data:

| Want | Use | Credentials |
|---|---|---|
| Notify a channel's subscribers | `POST /v1/channels/events` from your server | API key + publish HMAC |
| Send to the other players in a room | `TezClient.sendData(kind, payload)` / `sendChat()` on the engine connection | handshake key |

## Publishing from your server

Sign the exact raw body with HMAC-SHA256 over:

```js
const input = `TEZ-PUBLISH-V1\nPOST\n/v1/channels/events\n${apiKey}\n${timestamp}\n${nonce}\n${sha256Hex(body)}`;
```

with headers `x-tez-key`, `x-tez-timestamp` (unix seconds, ±300 s),
`x-tez-nonce` (32 lowercase hex, single use) and `x-tez-signature` (64
lowercase hex). The body is `{"channels":[…up to 16],"event":"…","data":…}`,
optionally `"exclude_socket_id":"…"`, up to 64 KB; a success is
`202 {"accepted":true,"event_id":"…"}`.

## Channel authorization

Private and presence channels need a grant your server signs — the Tez server
never issues one and never sees your session cookies:

```js
const payload = base64url(JSON.stringify({
  v: 1, api_key: apiKey, socket_id, channel, exp: Math.floor(Date.now() / 1000) + 30,
  user_id, user_info,           // required on presence-, ignored on private-
}));
const auth = `${payload}.${base64url(hmac('TEZ-SUBSCRIBE-V1\n' + payload))}`;
```

No other claim is accepted, `exp` must be in the future and at most 60 s out,
and the grant is bound to that single `socket_id`, so mint one per
subscription. The SDK POSTs `{channel_name, socket_id}` to `authEndpoint` and
expects `{auth}`; outside a browser page the endpoint has no base URL to
resolve against, so pass an absolute `authEndpoint` or an `authorizer`
function. [`scripts/channels-smoke.mjs`](scripts/channels-smoke.mjs) is a
runnable reference for both the grant and the publish signatures.

## API Reference

### TezClient (UDP Engine)

#### Constructor

```typescript
new TezClient(options: TezClientConfig, transport: TezTransport)
```

The client is transport-agnostic: pass a `WebSocketTunnelTransport` (browser),
`UdpTransport` (Node, via `createTezClient` from `@cloudfort/tez-sdk/node`), a
`WebTransportDatagramTransport`, or your own `TezTransport`.

**Options:**

| Option | Description |
|---|---|
| `token` | Handshake token (string or bytes). Dev servers accept anything; with an auth key it must be a backend-minted HMAC token — v1 (48 bytes, `mintToken`) or per-app v2 (`--auth-apps-mysql`, opaque variable-length; mint server-side from the app's registry secret) |
| `room` | Room to join automatically after every handshake — including re-handshakes after a redirect or reconnect |
| `handshakeTimeoutMs` | How long to keep retrying Hellos before giving up (default 10 000) |
| `helloRetryMs` | Hello retry cadence (default 500) |
| `pingIntervalMs` | Heartbeat interval (default 2 000; the server evicts peers silent for 10 s) |
| `serverSilenceTimeoutMs` | No packet from the server within this window → connection loss (default 8 000) |
| `joinTimeoutMs` / `joinAttempts` | JoinRoom retry watchdog (default 5 000 ms / 3 attempts) |
| `retransmitIntervalMs` / `maxRetransmits` | Shortest resend delay and resend budget for reliable messages (default 200 ms / 8). On slow links the delay is two round trips |
| `maxRedirects` | Consecutive `RoomRedirect` hops tolerated before `disconnected { reason: RedirectLoop }` (default 4). The counter resets on every successful room join |
| `reconnectMax` | Reconnect attempts per connection-loss episode before `disconnected { reason: ReconnectFailed }` (default 3; `0` disables reconnecting) |
| `reconnectDelayMs` | Base reconnect backoff; attempt N waits `base × 2^(N−1)` ms (default 500, no jitter) |
| `createTransport` | Optional factory `(target: { host, port, addr }) => TezTransport` used to rebind on redirects and reconnects. Usually unnecessary: `UdpTransport` retargets in place, and tunnel clients go through the bridge repoint below. Provide it to map redirect addrs to custom bridge URLs |
| `protocol` | `'udp'` (default) or `'ws'` — only read by `createTezClient` from `@cloudfort/tez-sdk/node`: `'ws'` tunnels the same binary frames over TCP through a `TezBridge` (survives restrictive networks, works in browsers) |
| `bridgeUrl` | Bridge endpoint for `protocol: 'ws'` (e.g. `wss://tez.cloudfort.ir/tez`). Defaults to `ws://<host>:<port>/tez` |
| `debug` | Log connect/disconnect transitions |

#### Switching UDP ↔ TCP (WebSocket tunnel)

```typescript
import { createTezClient } from '@cloudfort/tez-sdk/node';

// Raw UDP straight to the engine (default):
const udp = createTezClient({ host: 'tez.cloudfort.ir', port: 9000 }, { room: 'arena' });

// Same code, same binary protocol — just over TCP via the TezBridge tunnel:
const tcp = createTezClient(
  { host: 'tez.cloudfort.ir', port: 9000 },
  { room: 'arena', protocol: 'ws', bridgeUrl: 'wss://tez.cloudfort.ir/tez' },
);
```

The tunnel side needs a running `TezBridge` (see `scripts/bridge-server.mjs`,
shipped in the package): it relays one binary WebSocket frame per raw Tez
datagram to the engine's UDP socket, per connection.

#### Methods

- `connect()` — Open the transport, handshake, auto-join; resolves with `{ peerId, tickRate }`
- `disconnect()` — Disconnect from the server
- `joinRoom(room)` / `leaveRoom()` — Move in and out of engine rooms (`leaveRoom` also stops automatic re-joins)
- `sendInput(vel, facing)` — Send movement at the tick rate (`vel` is `{x, y}` units/s, `facing` radians)
- `sendAction(kind, target)` — Reliable action relayed to the room
- `sendChat(text)` — Reliable text for the room, sender excluded
- `sendData(kind, payload)` / `sendBinaryData(kind, bytes)` — Reliable structured or binary payloads for the room, relayed as the native Custom message
- `on(event, callback)` — Subscribe to events

#### Events

- `connected` — Handshake finished, carries `peerId` and `tickRate` (fires again after each redirect/reconnect re-handshake)
- `disconnected` — Connection closed, carries `reason` (`Requested`, `HandshakeTimeout`, `ServerSilence`, `TransportError`, `RedirectLoop`, `ReconnectFailed`, `RedirectUnsupported`)
- `redirected` — `{ addr }` — the room lives on another engine node; the client is rebinding its transport and will re-join automatically
- `reconnecting` — `{ attempt }` (1-based) — a reconnect attempt started after server silence or transport loss
- `joinSucceeded` / `joinFailed` / `leftRoom` — Room membership flow
- `snapshot` — World state update received
- `data` / `binaryData` / `custom` — Relayed Custom payload, stamped with the sender's peer
- `chat` — Relayed chat text from another peer
- `playerJoined` / `playerLeft` — Room membership changes
- `pong` — Heartbeat answered, carries `rttMs`
- `error` — Fired on error

#### Transparent redirects & reconnect

Matching the Rust reference client (`tez-client`), clustering is invisible
to callers:

1. When the server answers `JoinRoom` with `RoomRedirect { addr }`, the
   client emits `redirected`, resets the session, and rebinds the
   transport to `addr` — a fresh socket for Node's `UdpTransport`, or a
   `{"type":"tez:repoint","addr":"host:port"}` control frame that asks a
   `TezBridge` to re-point the tunnel's UDP leg (browser path, supported
   by the SDK bridge; disable with `redirectAware: false`). The bridge
   only moves to a node the engine announced to that same connection, or
   one listed in its `allowedTargets` option, and answers `forbidden`
   otherwise. A custom
   `createTransport` factory overrides both. The handshake then restarts
   from Hello and the remembered room is re-joined automatically. More
   than `maxRedirects` consecutive hops end the session with
   `RedirectLoop`; a transport that cannot rebind ends it with
   `RedirectUnsupported`.
2. On server silence or transport close while connected, the client emits
   `reconnecting` per attempt (up to `reconnectMax`) with exponential
   backoff (`reconnectDelayMs × 2^(N−1)`), re-opens the transport, and
   runs the full re-handshake + auto-rejoin. Exhausting the budget ends
   the session with `ReconnectFailed`; `reconnectMax: 0` restores the
   fail-fast behavior of SDK ≤ 0.1.12.

Redirect and reconnect counters reset whenever a room join is confirmed.

### TezChannelsClient (WebSocket Channels)

#### Constructor

```typescript
new TezChannelsClient(options: TezChannelsOptions)
```

**Options:**

| Option | Description |
|---|---|
| `url` | Server origin or full `/v1/channels/ws` URL (HTTP(S) auto-converts to WS(S)) |
| `apiKey` | Public Tez API key |
| `authEndpoint` | Auth URL for private/presence channels (default: `/broadcasting/auth`, resolved against the page URL; must be absolute elsewhere) |
| `authorizer` | Custom promise-style authorizer (replaces `authEndpoint`) |
| `auth.headers` | Extra headers for auth requests |
| `auth.credentials` | Fetch credentials mode (default: `same-origin`) |
| `reconnect` | `false` to disable, or `{ initialDelayMs, maxDelayMs }` (cap 30 s) |

#### Methods

- `connect()` — Start connection
- `disconnect()` — Disconnect and stop reconnecting
- `subscribe(channel: string)` — Subscribe to a channel, returns `TezChannel`
- `channel(name)` / `privateChannel(name)` / `presenceChannel(name)` — Shorthand subscribe
- `leaveChannel(name)` / `leave(name)` / `leaveAllChannels()` — Unsubscribe

#### TezChannel

- `listen(event, callback)` — Listen for channel events
- `listenToAll(callback)` — Listen for all events
- `subscribed(callback)` — Called when subscription succeeds
- `here(callback)` — Presence member snapshot
- `joining(callback)` / `leaving(callback)` — Presence member changes
- `sendEvent(event, data)` — Writes an event frame; `false` once the server has refused one (Tez never accepts client uplink, and the refusal is reported as `unsupported`)
- `subscribe()` / `unsubscribe()` / `leave()` — Lifecycle

## Laravel Echo Connector

```typescript
import Echo from 'laravel-echo';
import { TezEchoConnector } from '@cloudfort/tez-sdk/echo';

window.Echo = new Echo({
  broadcaster: TezEchoConnector,
  url: 'https://tez.example',
  key: 'app-key',
  authEndpoint: '/broadcasting/auth',
});

window.Echo.private('orders.8')
  .listen('OrderUpdated', e => console.log(e));

window.Echo.join('room.1')
  .here(members => console.log('online:', members))
  .joining(m => console.log('joined:', m))
  .leaving(m => console.log('left:', m));
```

The connector auto-detects the Laravel CSRF token from `window.Laravel` or a
`<meta name="csrf-token">` tag. Pass `bearerToken` for Sanctum/API auth.

### Socket ID and `toOthers()`

```typescript
axios.interceptors.request.use(config => {
  const id = window.Echo.socketId();
  if (id) config.headers['X-Socket-ID'] = id;
  return config;
});
```

## Protocol

### UDP Engine

Tez uses a custom binary protocol over UDP (or WebSocket fallback):

- **Handshake** — HMAC-SHA256 authenticated connection
- **Input** — Client → Server (20-30 Hz)
- **Snapshot** — Server → Client (10-30 Hz, adaptive)
- **Custom** — Bidirectional binary messages

### WebSocket Channels

JSON text frames over WebSocket at `/v1/channels/ws?key=<api_key>`:

- **welcome** — Server assigns `socket_id` on connect
- **subscribe/unsubscribe** — Client manages channel subscriptions
- **event** — Server delivers events published through `POST /v1/channels/events`
- **member_added/member_removed** — Presence channel membership changes
- **ping/pong** — Bidirectional keepalive

Clients send `subscribe`, `unsubscribe`, `ping` and `pong` only; every other
frame type is answered with `invalid_request`.

## Proxy Configuration

Place nginx in front of the channels HTTP/WS endpoint:

```nginx
location /v1/channels/ {
    proxy_pass http://127.0.0.1:9102;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 86400s;
}
```

Always terminate TLS at the proxy; the backend listens on plain HTTP/WS.

## Security and Delivery Limitations

- **Live delivery only.** HTTP 202 means *accepted by the broadcasting
  backend*, not acknowledged by recipients. There is no event history,
  offline replay, or exactly-once guarantee.
- **No client uplink.** Channels never carry client → server events; the first
  `sendEvent()` is answered with a refusal that the client reports as
  `unsupported` and remembers. Use `POST /v1/channels/events` or
  `TezClient.sendData`.
- **Presence joins are not announced.** The broadcasting server adds a joining
  member to its own state and answers that member with a snapshot, but does not
  fan out `member_added`, and its revision counter still advances on the join.
  Existing subscribers keep a stale roster, and the first `member_removed`
  reaches them as a revision jump — the SDK surfaces `presence_gap` and
  reconnects to get a fresh snapshot. See `scripts/channels-smoke.mjs`.
- **No signing secrets on the frontend.** Private/presence authorization
  goes through your application server, which signs the grant; the browser
  never sees the HMAC secret.
- **Origin validation.** The server validates browser `Origin` headers and
  rejects `Origin: null`.
- **Rate limits.** Default publish rate: 100 req/s per key (burst 200);
  subscription rate: 20/s per socket (burst 40).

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

## Ecosystem

All SDKs and tools by [Cloudfort Tech](https://github.com/Cloudfort-Tech):

### Tez — Realtime UDP Engine

| SDK | Language | Repository |
|-----|----------|------------|
| **Tez Engine** | Rust | [Cloudfort-Tech/tez](https://github.com/Cloudfort-Tech/tez) *(private)* |
| **JS/TS SDK** | TypeScript | [Cloudfort-Tech/js-udp-tez](https://github.com/Cloudfort-Tech/js-udp-tez) |
| **PHP SDK** | PHP | [Cloudfort-Tech/php-udp-tez](https://github.com/Cloudfort-Tech/php-udp-tez) |

### Callum — Voice & Communication

| SDK | Language | Repository |
|-----|----------|------------|
| **React Native** | TypeScript | [Cloudfort-Tech/react-native-callum-voice](https://github.com/Cloudfort-Tech/react-native-callum-voice) |
| **Unity** | C# | [Cloudfort-Tech/unity-callum-voice](https://github.com/Cloudfort-Tech/unity-callum-voice) |
| **.NET** | C# | [Cloudfort-Tech/dotnet-callum-voice](https://github.com/Cloudfort-Tech/dotnet-callum-voice) |
| **Swift** | Swift | [Cloudfort-Tech/swift-callum-voice](https://github.com/Cloudfort-Tech/swift-callum-voice) |
| **Unreal** | C++ | [Cloudfort-Tech/unreal-callum-voice](https://github.com/Cloudfort-Tech/unreal-callum-voice) |
| **Dart/Flutter** | Dart | [Cloudfort-Tech/dart-callum-voice](https://github.com/Cloudfort-Tech/dart-callum-voice) |
| **Java/Android** | Java | [Cloudfort-Tech/java-callum-voice](https://github.com/Cloudfort-Tech/java-callum-voice) |
| **JavaScript** | JavaScript | [Cloudfort-Tech/js-callum-voice](https://github.com/Cloudfort-Tech/js-callum-voice) |

## License

MIT © [Cloudfort Tech](https://github.com/Cloudfort-Tech)

## Contributing

Contributions welcome! Open an issue or a pull request on GitHub.
