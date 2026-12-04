import { TezChannelsClient, TezChannelError } from '../channels/index.js';
import type { TezChannelsOptions, ChannelAuthorizer, ChannelAuthResponse, ConnectionStatus } from '../channels/index.js';
import { unsupported, validateChannel } from '../channels/protocol.js';
import { TezEchoChannel, TezEchoPrivateChannel, TezEchoPresenceChannel } from './channel.js';

export type EchoAuthorizationCallback = (error: unknown, response?: ChannelAuthResponse | null) => void;
export type TezEchoAuthorizer = (channel: { name: string }, options: TezEchoOptions) => {
  authorize(socketId: string, callback: EchoAuthorizationCallback, signal?: AbortSignal): void;
};
type EchoOptionsBase = Omit<TezChannelsOptions, 'apiKey' | 'authorizer'> & {
  broadcaster?: typeof TezEchoConnector;
  namespace?: string | false;
  csrfToken?: string | null;
  bearerToken?: string | null;
  withCredentials?: boolean;
  withoutInterceptors?: boolean;
  /** Standard Echo callback-style authorizer factory. */
  authorizer?: TezEchoAuthorizer;
  /** Native promise-style authorizer, as an alternative to the Echo factory. */
  channelAuthorizer?: ChannelAuthorizer;
};
export type TezEchoOptions = EchoOptionsBase & ({ apiKey: string; key?: string } | { key: string; apiKey?: string });
export type TezEchoResolvedOptions = TezEchoOptions & {
  broadcaster: typeof TezEchoConnector;
  namespace: string | false;
  auth: { headers: Record<string, string>; credentials: RequestCredentials };
  authEndpoint: string;
};

export class TezEchoConnector {
  readonly options: TezEchoResolvedOptions;
  readonly channels: Record<string, TezEchoChannel> = Object.create(null) as Record<string, TezEchoChannel>;
  readonly client: TezChannelsClient;

  constructor(options: TezEchoOptions) {
    if (options.authorizer && options.channelAuthorizer) throw new TypeError('Choose one channel authorizer.');
    const headers = { ...options.auth?.headers };
    const browserToken = typeof window !== 'undefined'
      ? (window as Window & { Laravel?: { csrfToken?: string } }).Laravel?.csrfToken : undefined;
    const token = browserToken || options.csrfToken || (typeof document !== 'undefined'
      ? document.querySelector?.('meta[name="csrf-token"]')?.getAttribute('content') : undefined);
    if (token) headers['X-CSRF-TOKEN'] = token;
    if (options.bearerToken) headers.Authorization = `Bearer ${options.bearerToken}`;
    this.options = {
      ...options,
      broadcaster: TezEchoConnector,
      namespace: options.namespace ?? 'App.Events',
      authEndpoint: options.authEndpoint ?? '/broadcasting/auth',
      auth: { headers, credentials: options.auth?.credentials ?? (options.withCredentials ? 'include' : 'same-origin') },
    };
    this.client = new TezChannelsClient({
      ...this.options,
      apiKey: options.apiKey ?? options.key!,
      authorizer: options.channelAuthorizer ?? (options.authorizer ? this.adaptAuthorizer(options.authorizer) : undefined),
      autoConnect: false,
    });
    if (options.autoConnect !== false) this.connect();
  }

  connect(): void { this.client.connect(); }
  disconnect(): void { this.client.disconnect(); }
  socketId(): string | undefined { return this.client.socketId(); }
  connectionStatus(): ConnectionStatus { return this.client.connectionStatus(); }
  onConnectionChange(callback: (status: ConnectionStatus) => void): () => void { return this.client.onConnectionChange(callback); }
  listen(name: string, event: string, callback: CallableFunction): TezEchoChannel { return this.channel(name).listen(event, callback); }
  channel(name: string): TezEchoChannel {
    validateChannel(name);
    if (!this.channels[name]) {
      const Channel = name.startsWith('presence-') ? TezEchoPresenceChannel
        : name.startsWith('private-') ? TezEchoPrivateChannel : TezEchoChannel;
      this.channels[name] = new Channel(name, this.client, this.options);
    }
    return this.channels[name];
  }
  privateChannel(name: string): TezEchoPrivateChannel { return this.channel(`private-${name}`) as TezEchoPrivateChannel; }
  presenceChannel(name: string): TezEchoPresenceChannel { return this.channel(`presence-${name}`) as TezEchoPresenceChannel; }
  encryptedPrivateChannel(_name: string): never { return unsupported('encrypted channels'); }
  leave(name: string): void {
    for (const channel of [name, `private-${name}`, `presence-${name}`]) this.leaveChannel(channel);
  }
  leaveChannel(name: string): void {
    const channel = this.channels[name];
    if (!channel) return;
    delete this.channels[name];
    channel.unsubscribe();
  }
  leaveAllChannels(): void { for (const name of Object.keys(this.channels)) this.leaveChannel(name); }

  private adaptAuthorizer(factory: TezEchoAuthorizer): ChannelAuthorizer {
    return request => new Promise<ChannelAuthResponse>((resolve, reject) => {
      const { signal } = request;
      let settled = false;
      const abort = () => finish(new TezChannelError('auth_cancelled', 'Channel authorization cancelled.'));
      const finish: EchoAuthorizationCallback = (error, response) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        if (error || !response) reject(new TezChannelError('auth_error', 'Channel authorization failed.'));
        else resolve(response);
      };
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
      try { factory({ name: request.channel_name }, this.options).authorize(request.socket_id, finish, signal); }
      catch { finish(true); }
    });
  }
}
