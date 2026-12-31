import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { TezChannelsClient, TezChannelError } from '../src/channels/index.js';
import type { TezChannelsOptions } from '../src/channels/index.js';
import { FakeWebSocket, flush, grant } from './channels-support.js';

const clients: TezChannelsClient[] = [];
function client(options: Partial<TezChannelsOptions> = {}): TezChannelsClient {
  const result = new TezChannelsClient({ url: 'https://channels.example', apiKey: 'public/key', WebSocket: FakeWebSocket, ...options });
  clients.push(result);
  return result;
}
const socket = () => FakeWebSocket.sockets.at(-1)!;
const event = (channel = 'news', id = 'e1') => ({ type: 'event', channel, event: 'App\\Events\\News', data: { text: 'سلام' }, event_id: id });
beforeEach(() => { FakeWebSocket.sockets = []; });
afterEach(() => { clients.splice(0).forEach(c => c.disconnect()); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('native channels subscriptions and validation', () => {
  it('uses the browser default and exact endpoint, with no subscribe before welcome', () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const c = client({ WebSocket: undefined });
    const a = c.channel('news');
    expect(c.subscribe('news')).toBe(a);
    expect(socket().sent).toEqual([]);
    expect(socket().url).toBe('wss://channels.example/v1/channels/ws?key=public%2Fkey');
    socket().open();
    expect(c.socketId()).toBe('socket-1');
    expect(socket().sent).toEqual([{ v: 1, type: 'subscribe', channel: 'news' }]);
    expect(c.channel('news')).toBe(a);
    expect(socket().sent).toHaveLength(1);
  });

  it('routes per channel, handles all listeners, and bounds event duplicate delivery', () => {
    const c = client();
    const a = c.channel('news');
    const b = c.channel('other');
    const one = vi.fn(), two = vi.fn(), all = vi.fn(), other = vi.fn(), ready = vi.fn();
    a.listen('App\\Events\\News', one).listen('App\\Events\\News', two).listenToAll(all).subscribed(ready);
    b.listenToAll(other);
    socket().open();
    socket().frame(event());
    expect(one).not.toHaveBeenCalled();
    socket().frame({ type: 'subscribed', channel: 'news' });
    socket().frame({ type: 'subscribed', channel: 'news' });
    expect(ready).toHaveBeenCalledTimes(1);
    socket().frame(event()); socket().frame(event());
    expect(one).toHaveBeenCalledWith({ text: 'سلام' }, 'e1');
    expect(all).toHaveBeenCalledWith('App\\Events\\News', { text: 'سلام' }, 'e1');
    expect(other).not.toHaveBeenCalled();
    a.stopListening('App\\Events\\News', one).stopListeningToAll(all);
    socket().frame(event('news', 'e2'));
    expect(one).toHaveBeenCalledTimes(1);
    expect(two).toHaveBeenCalledTimes(2);
    expect(all).toHaveBeenCalledTimes(1);
    a.stopListening('App\\Events\\News');
    socket().frame(event('news', 'e3'));
    expect(two).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 1025; i++) socket().frame(event('news', `n${i}`));
    a.listenToAll(all);
    socket().frame(event());
    expect(all).toHaveBeenCalledTimes(2);
  });

  it('barriers immediate leave/rejoin until unsubscribed, ignores old handles and frames', () => {
    const c = client();
    const first = c.channel('news');
    socket().open();
    first.leave();
    const next = c.channel('news');
    const ready = vi.fn(); next.subscribed(ready);
    first.leave();
    expect(socket().sent.map(x => x.type)).toEqual(['subscribe', 'unsubscribe']);
    socket().frame({ type: 'subscribed', channel: 'news' });
    socket().frame(event());
    expect(ready).not.toHaveBeenCalled();
    socket().frame({ type: 'unsubscribed', channel: 'news' });
    expect(socket().sent.map(x => x.type)).toEqual(['subscribe', 'unsubscribe', 'subscribe']);
    socket().frame({ type: 'subscribed', channel: 'news' });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(() => first.subscribe()).toThrow(/new handle/);
    c.leaveAllChannels();
    expect(c.channels.size).toBe(0);
  });

  it('attributes a refused uplink and stops writing event frames', () => {
    const errors = vi.fn(); const c = client({ onError: errors });
    const ch = c.channel('news'); const channelError = vi.fn(); ch.error(channelError);
    socket().open(); socket().frame({ type: 'subscribed', channel: 'news' });
    expect(ch.sendEvent('chat-message', { text: 'Hello!' })).toBe(true);
    expect(socket().sent).toContainEqual({ v: 1, type: 'event', channel: 'news', event: 'chat-message', data: { text: 'Hello!' } });
    socket().frame({ type: 'error', code: 'invalid_request', message: 'Invalid request' });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'unsupported', channel: 'news' }));
    expect(channelError).toHaveBeenCalledTimes(1);
    expect(ch.sendEvent('chat-message', { text: 'again' })).toBe(false);
    expect(socket().sent.filter(x => x.type === 'event')).toHaveLength(1);
    expect(() => ch.sendEvent('a\n', {})).toThrow(/Event names/);
  });

  it('keeps client uplink for a server that relays event frames', () => {
    const errors = vi.fn(); const c = client({ onError: errors });
    const ch = c.channel('news');
    socket().open(); socket().frame({ type: 'subscribed', channel: 'news' });
    expect(ch.sendEvent('game:save', { data: 1 })).toBe(true);
    socket().frame(event('game:updated'));
    expect(errors).not.toHaveBeenCalled();
    expect(ch.sendEvent('game:save', { data: 2 })).toBe(true);
    expect(socket().sent.filter(x => x.type === 'event')).toHaveLength(2);
  });

  it('rejects invalid names, UTF-8 limits, controls and unsupported capabilities', () => {
    const c = client();
    for (const name of ['', '*', 'a/b', 'a b', 'é', 'x'.repeat(201)]) expect(() => c.channel(name)).toThrow(TezChannelError);
    expect(c.channel('._:-AZaz09')).toBeDefined();
    expect(c.channel('x'.repeat(200))).toBeDefined();
    const ch = c.channel('news');
    expect(() => ch.listen('é'.repeat(100), vi.fn())).not.toThrow();
    for (const name of ['', 'é'.repeat(101), 'a\n', '\ud800']) expect(() => ch.listen(name, vi.fn())).toThrow();
    expect(() => c.channel('private-encrypted-x')).toThrow(/encrypted/);
    expect(() => c.encryptedPrivateChannel('x')).toThrow(/encrypted/);
    expect(() => ch.whisper('x', {})).toThrow(/whispers/);
    expect(() => ch.here(vi.fn())).toThrow(/presence/);
    expect(() => client({ url: 'ftp://example.test' })).toThrow();
    expect(() => client({ url: 'ws://user:secret@example.test' })).toThrow();
  });

  it.each(['{secret', 'null', '{"v":2,"type":"ping"}', '{"v":1,"type":"unknown"}', '{"v":1,"type":"event","channel":"news"}'])('surfaces safe parse errors for %s', raw => {
    const errors = vi.fn(); const c = client({ onError: errors, reconnect: false });
    socket().open(); socket().raw(raw);
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_frame', message: 'Invalid Tez channel frame.' }));
    expect(c.socketId()).toBeUndefined(); expect(c.connectionStatus()).toBe('failed');
  });

  it('isolates callback failures and validates welcome ordering', () => {
    const errors = vi.fn(); const c = client({ onError: errors, reconnect: false });
    const ch = c.channel('news').listenToAll(() => { throw new Error('secret'); }).listenToAll(vi.fn());
    socket().open(); socket().frame({ type: 'subscribed', channel: 'news' }); socket().frame(event());
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'listener_error' }));
    expect(ch.isSubscribed).toBe(true);
    socket().frame({ type: 'welcome', socket_id: 'bad' });
    expect(c.socketId()).toBeUndefined();
    const early = client({ reconnect: false });
    socket().frame(event()); expect(early.connectionStatus()).toBe('failed');
  });
});

describe('authorization and cancellation', () => {
  it('POSTs Laravel JSON with configured headers, credentials and abort signal', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ auth: 'signed' })));
    const c = client({ fetch: fetcher, authEndpoint: 'https://app.example/broadcasting/auth', auth: { headers: { Authorization: 'Bearer token', 'X-CSRF-TOKEN': 'csrf' }, credentials: 'include' } });
    c.privateChannel('orders'); c.presenceChannel('team');
    expect(fetcher).not.toHaveBeenCalled();
    socket().open('s1'); await flush();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, request] = fetcher.mock.calls[0];
    expect(url).toBe('https://app.example/broadcasting/auth');
    expect(request).toMatchObject({ method: 'POST', credentials: 'include', redirect: 'error' });
    expect(JSON.parse(request!.body as string)).toEqual({ channel_name: 'private-orders', socket_id: 's1' });
    expect(new Headers(request!.headers).get('Content-Type')).toBe('application/json');
    expect(new Headers(request!.headers).get('Authorization')).toBe('Bearer token');
    expect(new Headers(request!.headers).get('X-CSRF-TOKEN')).toBe('csrf');
    expect(request!.signal).toBeInstanceOf(AbortSignal);
    expect(socket().sent).toEqual([
      { v: 1, type: 'subscribe', channel: 'private-orders', auth: 'signed' },
      { v: 1, type: 'subscribe', channel: 'presence-team', auth: 'signed' },
    ]);
  });

  it('ignores async completion after leave and permits independent reauthorization', async () => {
    const old = grant(), fresh = grant();
    const auth = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const c = client({ authorizer: auth });
    const first = c.privateChannel('orders'); socket().open();
    first.leave(); c.privateChannel('orders');
    expect(auth.mock.calls[0][0].signal.aborted).toBe(true);
    old.resolve({ auth: 'stale' }); fresh.resolve({ auth: 'fresh' }); await flush();
    expect(socket().sent).toEqual([{ v: 1, type: 'subscribe', channel: 'private-orders', auth: 'fresh' }]);
  });

  it('reauthorizes on a new socket and rejects stale socket callbacks and grants', async () => {
    vi.useFakeTimers();
    const old = grant(), fresh = grant();
    const auth = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const c = client({ authorizer: auth, reconnect: { initialDelayMs: 100, random: () => 1 } });
    c.privateChannel('orders'); socket().open('s1');
    const first = socket(); const staleMessage = [...first.listeners.get('message')!][0];
    first.close(); expect(c.socketId()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(100); socket().open('s2');
    expect(auth.mock.calls.map(call => call[0].socket_id)).toEqual(['s1', 's2']);
    expect(auth.mock.calls[0][0].signal.aborted).toBe(true);
    old.resolve({ auth: 'old' }); fresh.resolve({ auth: 'new' }); await flush();
    staleMessage({ data: JSON.stringify({ v: 1, type: 'welcome', socket_id: 'stale' }) });
    expect(c.socketId()).toBe('s2');
    expect(socket().sent).toEqual([{ v: 1, type: 'subscribe', channel: 'private-orders', auth: 'new' }]);
  });

  it('times out and cancels authorizers, reports safe errors, and retries explicitly', async () => {
    vi.useFakeTimers();
    const pending = grant(); const errors = vi.fn();
    const auth = vi.fn().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('grant secret')).mockResolvedValue({ auth: 'retry' });
    const c = client({ authorizer: auth, authTimeoutMs: 100 });
    const ch = c.privateChannel('x').error(errors); socket().open();
    await vi.advanceTimersByTimeAsync(100);
    expect(auth.mock.calls[0][0].signal.aborted).toBe(true);
    expect(errors).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'auth_timeout' }));
    pending.resolve({ auth: 'stale' }); await flush(); expect(socket().sent).toEqual([]);
    ch.subscribe(); await flush();
    expect(errors).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'auth_error', message: 'Channel authorization failed.' }));
    ch.subscribe(); await flush(); expect(socket().sent[0].auth).toBe('retry');
  });

  it('rejects a relative auth endpoint that has no base to resolve against', async () => {
    const fetcher = vi.fn<typeof fetch>(); const errors = vi.fn();
    client({ fetch: fetcher, onError: errors }).presenceChannel('room.1'); socket().open(); await flush();
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'auth_unconfigured', channel: 'presence-room.1' }));
    expect(fetcher).not.toHaveBeenCalled(); expect(socket().sent).toEqual([]);
  });

  it('resolves a relative auth endpoint against the page origin', async () => {
    vi.stubGlobal('location', { href: 'https://app.example/dashboard' });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ auth: 'signed' })));
    client({ fetch: fetcher }).privateChannel('orders'); socket().open(); await flush();
    expect(fetcher.mock.calls[0][0]).toBe('https://app.example/broadcasting/auth');
  });

  it.each([new Response('{}', { status: 403 }), new Response('{bad'), new Response('{"auth":4}'), new Response('{"auth":""}')])('handles rejected/malformed endpoint responses', async response => {
    const errors = vi.fn(); client({ fetch: vi.fn().mockResolvedValue(response), authEndpoint: 'https://app.example/broadcasting/auth' }).privateChannel('x').error(errors);
    socket().open(); await flush();
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'auth_error' }));
    expect(socket().sent).toEqual([]);
  });

  it('routes channel errors and permits retry without affecting other channels', () => {
    const errors = vi.fn(); const c = client();
    const ch = c.channel('news').error(errors); c.channel('other'); socket().open();
    socket().frame({ type: 'error', channel: 'news', code: 'rate_limit', message: 'Slow down' });
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: 'rate_limit', channel: 'news' }));
    ch.subscribe(); expect(socket().sent.filter(x => x.channel === 'news')).toHaveLength(2);
  });
});

describe('presence, heartbeat and reconnect', () => {
  it('normalizes snapshot IDs, uses first/last deltas, keeps removed metadata and clears stale UI', async () => {
    const c = client({ authorizer: () => ({ auth: 'signed' }) });
    const here = vi.fn(), joining = vi.fn(), leaving = vi.fn();
    const ch = c.presenceChannel('team').here(here).joining(joining).leaving(leaving);
    socket().open(); await flush();
    socket().frame({ type: 'subscribed', channel: ch.name, revision: 10, members: [{ user_id: '007', user_info: { name: 'Ada' } }] });
    expect([...ch.members.keys()]).toEqual(['007']);
    const added = { type: 'member_added', channel: ch.name, revision: 11, user_id: '2', user_info: { name: 'Bob' } };
    socket().frame(added); socket().frame(added);
    expect(joining).toHaveBeenCalledTimes(1);
    expect(joining).toHaveBeenCalledWith({ user_id: '2', user_info: { name: 'Bob' } });
    socket().frame({ type: 'member_removed', channel: ch.name, revision: 12, user_id: '007' });
    expect(leaving).toHaveBeenCalledWith({ user_id: '007', user_info: { name: 'Ada' } });
    c.disconnect();
    expect(ch.members.size).toBe(0); expect(ch.revision).toBeUndefined(); expect(ch.isSubscribed).toBe(false);
    expect(here).toHaveBeenLastCalledWith([]); expect(leaving).toHaveBeenCalledTimes(1);
  });

  it('rejects corrupt presence snapshots and revision gaps without partial roster mutation', async () => {
    const errors = vi.fn(); const c = client({ authorizer: () => ({ auth: 'signed' }), onError: errors, reconnect: false });
    const ch = c.presenceChannel('team'); socket().open(); await flush();
    socket().frame({ type: 'subscribed', channel: ch.name, revision: 1, members: [{ user_id: 'a', user_info: {} }] });
    socket().frame({ type: 'member_added', channel: ch.name, revision: 3, user_id: 'b', user_info: {} });
    expect(errors).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'presence_gap' })); expect(ch.members.size).toBe(0);
    c.connect(); socket().open('s2'); await flush();
    socket().frame({ type: 'subscribed', channel: ch.name, revision: 2, members: [{ user_id: 'a', user_info: {} }, { user_id: 'a', user_info: {} }] });
    expect(errors).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'invalid_frame' })); expect(ch.members.size).toBe(0);
  });

  it('responds to server JSON ping and sends idle ping with a 10-second pong deadline', async () => {
    vi.useFakeTimers(); const errors = vi.fn(); const c = client({ reconnect: false, onError: errors }); socket().open();
    socket().frame({ type: 'ping' }); expect(socket().sent).toEqual([{ v: 1, type: 'pong' }]);
    await vi.advanceTimersByTimeAsync(20_000); expect(socket().sent.at(-1)).toEqual({ v: 1, type: 'ping' });
    socket().frame({ type: 'pong' }); await vi.advanceTimersByTimeAsync(20_000);
    expect(c.connectionStatus()).toBe('connected');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'heartbeat_timeout' })); expect(c.connectionStatus()).toBe('failed');
  });

  it('uses capped exponential jitter and stops pending reconnect on disconnect', async () => {
    vi.useFakeTimers(); const statuses = vi.fn();
    const c = client({ reconnect: { initialDelayMs: 1000, maxDelayMs: 60_000, random: () => 1 }, onConnectionChange: statuses });
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const count = FakeWebSocket.sockets.length; socket().emit('error');
      await vi.advanceTimersByTimeAsync(delay - 1); expect(FakeWebSocket.sockets).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1); expect(FakeWebSocket.sockets).toHaveLength(count + 1);
    }
    socket().open(); socket().close();
    await vi.advanceTimersByTimeAsync(999); const count = FakeWebSocket.sockets.length;
    await vi.advanceTimersByTimeAsync(1); expect(FakeWebSocket.sockets).toHaveLength(count + 1);
    socket().close(); c.disconnect(); await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.sockets).toHaveLength(count + 1); expect(statuses).toHaveBeenLastCalledWith('disconnected');
  });

  it('supports manual disconnect/connect with preserved handles and status unsubscription', () => {
    const c = client({ autoConnect: false }); const ch = c.channel('news');
    expect(FakeWebSocket.sockets).toHaveLength(0);
    const status = vi.fn(); const off = c.onConnectionChange(status); c.connect(); socket().open();
    socket().frame({ type: 'subscribed', channel: 'news' }); c.disconnect(); off();
    const count = status.mock.calls.length; c.connect(); socket().open('new');
    expect(c.channel('news')).toBe(ch); expect(socket().sent).toEqual([{ v: 1, type: 'subscribe', channel: 'news' }]);
    expect(status).toHaveBeenCalledTimes(count);
  });

  it('times out missing welcome and missing subscribe/unsubscribe acknowledgements', async () => {
    vi.useFakeTimers(); const errors = vi.fn();
    const c = client({ reconnect: false, onError: errors, connectionTimeoutMs: 50, subscriptionTimeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50); expect(errors).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'connection_timeout' }));
    c.channel('news'); c.connect(); socket().open(); await vi.advanceTimersByTimeAsync(50);
    expect(errors).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'subscription_timeout' }));
    c.connect(); socket().open('s2'); socket().frame({ type: 'subscribed', channel: 'news' }); c.leaveChannel('news');
    await vi.advanceTimersByTimeAsync(50); expect(c.connectionStatus()).toBe('failed');
  });
});

describe('actual ws 8 transport', () => {
  it('reconnects over a real local WebSocket and obtains a new grant', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    const address = server.address(); if (typeof address === 'string' || !address) throw new Error('No server address');
    const received: Record<string, any>[] = []; let connections = 0;
    server.on('connection', (ws, req) => {
      expect(req.url).toBe('/v1/channels/ws?key=public');
      const id = `s${++connections}`;
      ws.send(JSON.stringify({ v: 1, type: 'welcome', socket_id: id }));
      ws.on('message', data => {
        const frame = JSON.parse(data.toString()); received.push(frame);
        if (frame.type === 'subscribe') {
          ws.send(JSON.stringify({ v: 1, type: 'subscribed', channel: frame.channel }));
          ws.send(JSON.stringify({ v: 1, ...event(frame.channel, id) }));
        }
        if (frame.type === 'pong' && id === 's1') ws.close();
      });
      ws.send(JSON.stringify({ v: 1, type: 'ping' }));
    });
    const auth = vi.fn(({ socket_id }: { socket_id: string }) => ({ auth: `grant-${socket_id}` }));
    const c = client({ url: `ws://127.0.0.1:${address.port}`, apiKey: 'public', WebSocket, authorizer: auth, reconnect: { initialDelayMs: 10, random: () => 1 } });
    const got = vi.fn(); c.privateChannel('orders').listenToAll(got);
    try {
      await vi.waitFor(() => expect(got.mock.calls.some(call => call[2] === 's2')).toBe(true));
      expect(auth.mock.calls.map(call => call[0].socket_id)).toEqual(['s1', 's2']);
      expect(received.filter(frame => frame.type === 'subscribe').map(frame => frame.auth)).toEqual(['grant-s1', 'grant-s2']);
      expect(received.some(frame => frame.type === 'pong' && frame.v === 1)).toBe(true);
    } finally {
      c.disconnect(); for (const ws of server.clients) ws.terminate();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});

describe('pusher-compatible presence', () => {
  it('delivers joins and leaves although the frames carry no revision', () => {
    const c = client({ authorizer: () => ({ auth: 'g' }) });
    const room = c.presenceChannel('room');
    const joined: string[] = [], left: string[] = [];
    room.joining(m => joined.push(m.user_id)).leaving(m => left.push(m.user_id));
    socket().open();
    return flush().then(() => {
      const push = (event: string, data: unknown) =>
        socket().raw(JSON.stringify({ event, channel: 'presence-room', data: JSON.stringify(data) }));
      push('pusher_internal:subscription_succeeded', { presence: { count: 1, hash: { a: {} } } });
      push('pusher_internal:member_added', { user_id: 'b', user_info: {} });
      push('pusher_internal:member_added', { user_id: 'b', user_info: {} });
      push('pusher_internal:member_removed', { user_id: 'a' });
      expect(joined).toEqual(['b']);
      expect(left).toEqual(['a']);
      expect([...room.members.keys()]).toEqual(['b']);
    });
  });
});
