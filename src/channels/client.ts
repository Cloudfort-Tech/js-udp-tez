import { TezChannel } from './channel.js';
import { parseFrame, TezChannelError, unsupported, validateChannel } from './protocol.js';
import type { ChannelFrame, ConnectionStatus, JsonValue } from './protocol.js';

// Both the browser constructor and ws 8 implement this EventTarget subset.
export interface ChannelWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: any) => void): void;
  removeEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: any) => void): void;
}
export type ChannelWebSocketConstructor = new (url: string) => ChannelWebSocket;
export interface ChannelAuthRequest { channel_name: string; socket_id: string; signal: AbortSignal }
export interface ChannelAuthResponse { auth: string }
export type ChannelAuthorizer = (request: ChannelAuthRequest) => ChannelAuthResponse | Promise<ChannelAuthResponse>;
export interface TezChannelsOptions {
  /** Server origin or full /v1/channels/ws URL. HTTP(S) is converted to WS(S). */
  url: string;
  apiKey: string;
  WebSocket?: ChannelWebSocketConstructor;
  autoConnect?: boolean;
  authEndpoint?: string;
  authorizer?: ChannelAuthorizer;
  auth?: { headers?: Record<string, string>; credentials?: RequestCredentials };
  fetch?: typeof globalThis.fetch;
  authTimeoutMs?: number;
  connectionTimeoutMs?: number;
  subscriptionTimeoutMs?: number;
  reconnect?: false | { initialDelayMs?: number; maxDelayMs?: number; random?: () => number };
  onError?: (error: TezChannelError) => void;
  onConnectionChange?: (status: ConnectionStatus) => void;
}
type Timer = ReturnType<typeof setTimeout>;
interface Subscription {
  handle: TezChannel;
  phase: 'idle' | 'authorizing' | 'subscribing' | 'subscribed';
  controller?: AbortController;
  timer?: Timer;
}

function duration(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isFinite(result) || result <= 0 || result > 2_147_483_647) throw new TypeError('Timeouts must be positive finite milliseconds.');
  return result;
}

// The server refuses a client event frame with a channel-less invalid_request, so the
// attribution has to happen here, from the frames we know we just wrote.
const refusedUplink = (channel: string) => new TezChannelError('unsupported',
  'Tez channels are downlink-only; publish from your server via POST /v1/channels/events, or use TezClient.sendData for room uplink.', channel);

export class TezChannelsClient {
  private readonly options: TezChannelsOptions;
  private readonly endpoint: string;
  private readonly Socket: ChannelWebSocketConstructor;
  private readonly subscriptions = new Map<string, Subscription>();
  // Wait for an unsubscribe acknowledgement before reusing a name on this socket.
  private readonly retiring = new Map<string, Timer>();
  private readonly errors = new Set<(error: TezChannelError) => void>();
  private readonly statuses = new Set<(status: ConnectionStatus) => void>();
  private socket?: ChannelWebSocket;
  private detach?: () => void;
  private id?: string;
  private status: ConnectionStatus = 'disconnected';
  private enabled = false;
  private session = 0;
  private attempts = 0;
  private reconnectTimer?: Timer;
  private heartbeatTimer?: Timer;
  private deadlineTimer?: Timer;
  private awaitingPong = false;
  private uplinkRefused = false;
  private readonly pendingUplink: string[] = [];
  private readonly authTimeout: number;
  private readonly connectionTimeout: number;
  private readonly subscriptionTimeout: number;
  private readonly initialDelay: number;
  private readonly maxDelay: number;

  constructor(options: TezChannelsOptions) {
    this.options = options;
    const url = new URL(options.url);
    if (url.username || url.password || url.hash) throw new TypeError('Channel URLs cannot contain credentials or fragments.');
    if (url.protocol === 'http:') url.protocol = 'ws:';
    if (url.protocol === 'https:') url.protocol = 'wss:';
    if (!['ws:', 'wss:'].includes(url.protocol)) throw new TypeError('Channels require a WS(S) or HTTP(S) URL.');
    if (url.pathname === '/' || url.pathname === '') url.pathname = '/v1/channels/ws';
    if (typeof options.apiKey !== 'string' || !options.apiKey.trim()) throw new TypeError('A public Tez API key is required.');
    url.searchParams.set('key', options.apiKey);
    this.endpoint = url.toString();
    this.Socket = options.WebSocket ?? globalThis.WebSocket;
    if (!this.Socket) throw new TypeError('WebSocket is unavailable; inject a ws 8 constructor on Node.js.');
    this.authTimeout = duration(options.authTimeoutMs, 10_000);
    this.connectionTimeout = duration(options.connectionTimeoutMs, 10_000);
    this.subscriptionTimeout = duration(options.subscriptionTimeoutMs, 10_000);
    const reconnect = options.reconnect || {};
    this.maxDelay = Math.min(30_000, duration(reconnect.maxDelayMs, 30_000));
    this.initialDelay = Math.min(this.maxDelay, duration(reconnect.initialDelayMs, 500));
    if (options.onError) this.errors.add(options.onError);
    if (options.onConnectionChange) this.statuses.add(options.onConnectionChange);
    if (options.autoConnect !== false) this.connect();
  }

  get channels(): ReadonlyMap<string, TezChannel> {
    return new Map([...this.subscriptions].map(([name, entry]) => [name, entry.handle]));
  }
  socketId(): string | undefined { return this.id; }
  connectionStatus(): ConnectionStatus { return this.status; }
  onConnectionChange(callback: (status: ConnectionStatus) => void): () => void {
    this.statuses.add(callback); return () => { this.statuses.delete(callback); };
  }
  onError(callback: (error: TezChannelError) => void): () => void {
    this.errors.add(callback); return () => { this.errors.delete(callback); };
  }
  connect(): this {
    this.enabled = true;
    if (!this.socket && !this.reconnectTimer) this.open();
    return this;
  }
  disconnect(): this {
    this.enabled = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.attempts = 0;
    this.invalidate();
    this.setStatus('disconnected');
    return this;
  }
  subscribe(name: string): TezChannel {
    validateChannel(name);
    let entry = this.subscriptions.get(name);
    if (!entry) {
      entry = { handle: new TezChannel(name, this), phase: 'idle' };
      this.subscriptions.set(name, entry);
    }
    this.request(entry.handle);
    return entry.handle;
  }
  channel(name: string): TezChannel { return this.subscribe(name); }
  privateChannel(name: string): TezChannel { return this.subscribe(`private-${name}`); }
  presenceChannel(name: string): TezChannel { return this.subscribe(`presence-${name}`); }
  encryptedPrivateChannel(_name: string): never { return unsupported('encrypted channels'); }
  leaveChannel(name: string): void {
    const entry = this.subscriptions.get(name);
    if (entry) this.release(entry.handle);
  }
  leave(name: string): void {
    for (const full of [name, `private-${name}`, `presence-${name}`]) this.leaveChannel(full);
  }
  leaveAllChannels(): void {
    for (const name of [...this.subscriptions.keys()]) this.leaveChannel(name);
  }

  /** @internal */
  request(handle: TezChannel): void {
    const entry = this.subscriptions.get(handle.name);
    if (!entry || entry.handle !== handle) throw new TezChannelError('channel_left', 'Create a new handle after leaving a channel.', handle.name);
    if (!this.id || !this.socket || entry.phase !== 'idle' || this.retiring.has(handle.name)) return;
    if (handle.name.startsWith('private-') || handle.name.startsWith('presence-')) {
      void this.authorize(entry, this.session, this.id);
    } else this.sendSubscription(entry);
  }
  /** @internal */
  release(handle: TezChannel): void {
    const entry = this.subscriptions.get(handle.name);
    if (!entry || entry.handle !== handle) return;
    const sent = entry.phase === 'subscribing' || entry.phase === 'subscribed';
    this.subscriptions.delete(handle.name);
    this.cancel(entry);
    if (sent && this.id) {
      const session = this.session;
      this.retiring.set(handle.name, setTimeout(() => {
        if (session === this.session) this.protocolFailure(new TezChannelError('subscription_timeout', 'Unsubscribe acknowledgement timed out.', handle.name));
      }, this.subscriptionTimeout));
      this.send({ v: 1, type: 'unsubscribe', channel: handle.name });
    }
    handle.reset();
  }
  /** @internal */
  report(error: TezChannelError): void {
    if (error.channel && error.code !== 'listener_error') this.subscriptions.get(error.channel)?.handle.fail(error);
    for (const callback of [...this.errors]) {
      try { callback(error); } catch { /* Error reporters must not recursively report themselves. */ }
    }
  }
  /** @internal */
  sendClientEvent(channel: string, event: string, data: JsonValue): boolean {
    if (this.uplinkRefused) {
      this.report(refusedUplink(channel));
      return false;
    }
    if (!this.send({ v: 1, type: 'event', channel, event, data })) return false;
    if (!this.pendingUplink.includes(channel)) this.pendingUplink.push(channel);
    return true;
  }
  /** @internal */
  protocolFailure(error: TezChannelError): void {
    this.lost();
    this.report(error);
  }

  private setStatus(status: ConnectionStatus): void {
    if (status === this.status) return;
    this.status = status;
    for (const callback of [...this.statuses]) {
      try { callback(status); }
      catch { this.report(new TezChannelError('listener_error', 'A connection callback failed.')); }
    }
  }
  private open(): void {
    if (!this.enabled) return;
    this.setStatus(this.attempts ? 'reconnecting' : 'connecting');
    if (!this.enabled || this.socket) return;
    const session = ++this.session;
    let socket: ChannelWebSocket;
    try { socket = new this.Socket(this.endpoint); }
    catch {
      this.lost();
      this.report(new TezChannelError('connection_error', 'Unable to create the channel WebSocket.'));
      return;
    }
    this.socket = socket;
    const current = () => this.socket === socket && this.session === session && this.enabled;
    const message = (event: { data: unknown }) => {
      if (!current()) return;
      let frame: ChannelFrame;
      try { frame = parseFrame(event.data); }
      catch (error) { this.protocolFailure(error as TezChannelError); return; }
      this.receive(frame);
    };
    const close = () => { if (current()) this.lost(); };
    const error = () => {
      if (current()) {
        this.lost();
        this.report(new TezChannelError('connection_error',
          'Channel WebSocket failed: the server answers 403 before the upgrade unless this page origin is listed in the app allowed_origins.'));
      }
    };
    socket.addEventListener('message', message);
    socket.addEventListener('close', close);
    socket.addEventListener('error', error);
    this.detach = () => {
      socket.removeEventListener('message', message);
      socket.removeEventListener('close', close);
      // Keep the guarded error listener: ws emits error if closed while CONNECTING.
    };
    this.deadlineTimer = setTimeout(() => {
      if (current()) this.protocolFailure(new TezChannelError('connection_timeout', 'Channel welcome timed out.'));
    }, this.connectionTimeout);
  }
  private cancel(entry: Subscription): void {
    entry.controller?.abort();
    entry.controller = undefined;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.phase = 'idle';
  }
  private invalidate(): void {
    ++this.session;
    const socket = this.socket;
    this.socket = undefined;
    this.id = undefined;
    this.detach?.();
    this.detach = undefined;
    clearTimeout(this.heartbeatTimer);
    clearTimeout(this.deadlineTimer);
    this.awaitingPong = false;
    for (const timer of this.retiring.values()) clearTimeout(timer);
    this.retiring.clear();
    for (const entry of this.subscriptions.values()) this.cancel(entry);
    try { socket?.close(); } catch { /* Already closed or a failed handshake. */ }
    for (const entry of [...this.subscriptions.values()]) entry.handle.reset();
  }
  private lost(): void {
    this.invalidate();
    if (!this.enabled) return;
    if (this.options.reconnect === false) { this.setStatus('failed'); return; }
    const reconnect = this.options.reconnect || {};
    const cap = Math.min(this.maxDelay, this.initialDelay * 2 ** Math.min(this.attempts++, 30));
    let random = 0.5;
    try { random = (reconnect.random ?? Math.random)(); } catch { /* Use deterministic midpoint on a broken random source. */ }
    if (!Number.isFinite(random)) random = 0.5;
    // Equal jitter avoids hot retry loops while preserving a hard 30-second cap.
    const delay = cap * (0.5 + Math.max(0, Math.min(1, random)) * 0.5);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open();
    }, delay);
    this.setStatus('reconnecting');
  }
  private send(frame: object): boolean {
    if (!this.socket || this.socket.readyState !== 1) return false;
    try { this.socket.send(JSON.stringify(frame)); return true; }
    catch {
      this.protocolFailure(new TezChannelError('send_error', 'Unable to send a channel frame.'));
      return false;
    }
  }
  private heartbeat(): void {
    clearTimeout(this.heartbeatTimer);
    if (!this.id || this.awaitingPong) return;
    const session = this.session;
    this.heartbeatTimer = setTimeout(() => {
      if (session !== this.session || !this.id) return;
      if (!this.send({ v: 1, type: 'ping' })) return;
      this.awaitingPong = true;
      this.deadlineTimer = setTimeout(() => {
        if (session === this.session) this.protocolFailure(new TezChannelError('heartbeat_timeout', 'Channel heartbeat timed out.'));
      }, 10_000);
    }, 20_000);
  }
  private receive(frame: ChannelFrame): void {
    if (frame.type === 'welcome') {
      if (this.id) { this.protocolFailure(new TezChannelError('invalid_frame', 'Duplicate channel welcome.')); return; }
      clearTimeout(this.deadlineTimer);
      this.id = frame.socket_id;
      this.pendingUplink.length = 0;
      this.attempts = 0;
      this.heartbeat();
      this.setStatus('connected');
      for (const entry of [...this.subscriptions.values()]) {
        if (this.subscriptions.get(entry.handle.name) === entry) this.request(entry.handle);
      }
      return;
    }
    if (frame.type === 'error') {
      if (!frame.channel && frame.code === 'invalid_request' && this.pendingUplink.length) {
        this.uplinkRefused = true;
        for (const channel of this.pendingUplink.splice(0)) this.report(refusedUplink(channel));
        return;
      }
      if (frame.channel) {
        const entry = this.subscriptions.get(frame.channel);
        if (entry && !this.retiring.has(frame.channel)) { this.cancel(entry); entry.handle.reset(); }
        if (this.retiring.has(frame.channel)) return;
      }
      this.report(new TezChannelError(frame.code, frame.message, frame.channel));
      return;
    }
    if (!this.id) { this.protocolFailure(new TezChannelError('invalid_frame', 'Channel frame received before welcome.')); return; }
    if (frame.type === 'ping') this.send({ v: 1, type: 'pong' });
    else if (frame.type === 'pong') { this.awaitingPong = false; clearTimeout(this.deadlineTimer); }
    else if (frame.type === 'unsubscribed') {
      if (this.retiring.has(frame.channel)) {
        clearTimeout(this.retiring.get(frame.channel));
        this.retiring.delete(frame.channel);
        const next = this.subscriptions.get(frame.channel);
        if (next) this.request(next.handle);
      } else {
        const entry = this.subscriptions.get(frame.channel);
        if (entry) { this.cancel(entry); entry.handle.reset(); }
      }
    } else {
      const entry = this.subscriptions.get(frame.channel);
      if (entry && !this.retiring.has(frame.channel)) {
        if (frame.type === 'subscribed' && entry.phase === 'subscribing') {
          clearTimeout(entry.timer);
          entry.timer = undefined;
          entry.phase = 'subscribed';
          entry.handle.accept(frame);
        } else if (entry.phase === 'subscribed') entry.handle.accept(frame);
      }
    }
    this.heartbeat();
  }
  private sendSubscription(entry: Subscription, auth?: string): void {
    entry.phase = 'subscribing';
    const session = this.session;
    entry.timer = setTimeout(() => {
      if (session === this.session) this.protocolFailure(new TezChannelError('subscription_timeout', 'Subscribe acknowledgement timed out.', entry.handle.name));
    }, this.subscriptionTimeout);
    if (!this.send({ v: 1, type: 'subscribe', channel: entry.handle.name, ...(auth === undefined ? {} : { auth }) })) this.cancel(entry);
  }
  private async authorize(entry: Subscription, session: number, socketId: string): Promise<void> {
    const controller = new AbortController();
    entry.controller = controller;
    entry.phase = 'authorizing';
    const current = () => !controller.signal.aborted && this.session === session && this.id === socketId
      && this.subscriptions.get(entry.handle.name) === entry && entry.controller === controller;
    entry.timer = setTimeout(() => {
      if (!current()) return;
      this.cancel(entry);
      this.report(new TezChannelError('auth_timeout', 'Channel authorization timed out.', entry.handle.name));
    }, this.authTimeout);
    try {
      const request = { channel_name: entry.handle.name, socket_id: socketId, signal: controller.signal };
      const response = this.options.authorizer ? await this.options.authorizer(request) : await this.fetchAuth(request);
      if (!current()) return;
      if (!response || typeof response.auth !== 'string' || !response.auth.trim()) throw new Error('Invalid grant');
      clearTimeout(entry.timer);
      entry.controller = undefined;
      this.sendSubscription(entry, response.auth);
    } catch (error) {
      if (!current()) return;
      this.cancel(entry);
      const surfaced = error instanceof TezChannelError && error.code === 'auth_unconfigured'
        ? error : new TezChannelError('auth_error', 'Channel authorization failed.', entry.handle.name);
      this.report(surfaced);
    }
  }
  private authTarget(channel: string): string {
    const endpoint = this.options.authEndpoint ?? '/broadcasting/auth';
    try { return new URL(endpoint, globalThis.location?.href).toString(); }
    catch {
      throw new TezChannelError('auth_unconfigured',
        'Private and presence channels need an absolute authEndpoint or an authorizer; a relative URL has no base outside a browser page.',
        channel);
    }
  }
  private async fetchAuth(request: ChannelAuthRequest): Promise<ChannelAuthResponse> {
    const fetcher = this.options.fetch ?? globalThis.fetch;
    if (!fetcher) throw new Error('Fetch unavailable');
    const headers = new Headers(this.options.auth?.headers);
    headers.set('Content-Type', 'application/json');
    headers.set('Accept', 'application/json');
    const response = await fetcher(this.authTarget(request.channel_name), {
      method: 'POST', headers, credentials: this.options.auth?.credentials ?? 'same-origin',
      redirect: 'error', signal: request.signal,
      body: JSON.stringify({ channel_name: request.channel_name, socket_id: request.socket_id }),
    });
    if (!response.ok) throw new Error('Authorization denied');
    return await response.json() as ChannelAuthResponse;
  }
}
