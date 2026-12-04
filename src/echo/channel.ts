import { TezChannelError } from '../channels/index.js';
import type { TezChannel, TezChannelsClient, JsonValue } from '../channels/index.js';
import { unsupported, validateEvent } from '../channels/protocol.js';

// Match Echo's public event formatter without depending on internal package paths.
export class TezEventFormatter {
  constructor(private namespace: string | false | undefined = 'App.Events') {}
  format(event: string): string {
    if (event.startsWith('.') || event.startsWith('\\')) return event.substring(1);
    return (this.namespace ? `${this.namespace}.${event}` : event).replace(/\./g, '\\');
  }
  setNamespace(value: string | false): void { this.namespace = value; }
  unformat(event: string): string {
    const prefix = this.namespace ? this.namespace.replace(/\./g, '\\') + '\\' : '';
    return prefix && event.startsWith(prefix) ? event.substring(prefix.length) : '.' + event;
  }
}

export class TezEchoChannel {
  readonly notificationCreatedEvent = '.Illuminate\\Notifications\\Events\\BroadcastNotificationCreated';
  readonly eventFormatter: TezEventFormatter;
  subscription: TezChannel;
  private events = new Map<string, Set<CallableFunction>>();
  private all = new Set<CallableFunction>();
  private lifecycle = new Map<string, Set<CallableFunction>>();

  constructor(readonly name: string, protected readonly client: TezChannelsClient, readonly options: { namespace: string | false }) {
    this.eventFormatter = new TezEventFormatter(options.namespace);
    this.subscription = client.subscribe(name);
    this.bind();
  }
  subscribe(): void {
    const next = this.client.subscribe(this.name);
    if (next !== this.subscription) { this.subscription = next; this.bind(); }
  }
  unsubscribe(): void { this.subscription.unsubscribe(); }
  listen(event: string, callback: CallableFunction): this { return this.on(this.eventFormatter.format(event), callback); }
  on(event: string, callback: CallableFunction): this {
    validateEvent(event);
    if (!this.events.has(event)) this.events.set(event, new Set());
    this.events.get(event)!.add(callback);
    return this;
  }
  listenToAll(callback: CallableFunction): this { this.all.add(callback); return this; }
  stopListening(event: string, callback?: CallableFunction): this {
    const formatted = this.eventFormatter.format(event);
    if (callback) this.events.get(formatted)?.delete(callback); else this.events.delete(formatted);
    return this;
  }
  stopListeningToAll(callback?: CallableFunction): this {
    if (callback) this.all.delete(callback); else this.all.clear();
    return this;
  }
  subscribed(callback: CallableFunction): this {
    this.register('subscribed', callback);
    if (this.subscription.isSubscribed) this.invoke([callback]);
    return this;
  }
  error(callback: CallableFunction): this { return this.register('error', callback); }
  notification(callback: CallableFunction): this { return this.listen(this.notificationCreatedEvent, callback); }
  stopListeningForNotification(callback?: CallableFunction): this { return this.stopListening(this.notificationCreatedEvent, callback); }
  listenForWhisper(_event: string, _callback: CallableFunction): never { return unsupported('client whispers'); }
  stopListeningForWhisper(_event: string, _callback?: CallableFunction): never { return unsupported('client whispers'); }

  protected register(event: string, callback: CallableFunction): this {
    if (!this.lifecycle.has(event)) this.lifecycle.set(event, new Set());
    this.lifecycle.get(event)!.add(callback);
    return this;
  }
  protected invoke(callbacks: Iterable<CallableFunction>, ...args: unknown[]): void {
    for (const callback of [...callbacks]) {
      try { callback(...args); }
      catch { this.client.report(new TezChannelError('listener_error', 'An Echo callback failed.', this.name)); }
    }
  }
  private bind(): void {
    this.subscription.listenToAll((event, data) => {
      this.invoke(this.events.get(event) ?? [], data);
      if (this.subscription.isSubscribed) this.invoke(this.all, this.eventFormatter.unformat(event), data);
    }).subscribed(() => this.invoke(this.lifecycle.get('subscribed') ?? []))
      .error(error => this.invoke(this.lifecycle.get('error') ?? [], error));
    if (this.name.startsWith('presence-')) {
      this.subscription.here(members => this.invoke(this.lifecycle.get('here') ?? [], members.map(member => member.user_info)))
        .joining(member => this.invoke(this.lifecycle.get('joining') ?? [], member.user_info))
        .leaving(member => this.invoke(this.lifecycle.get('leaving') ?? [], member.user_info));
    }
  }
}

export class TezEchoPrivateChannel extends TezEchoChannel {
  whisper(_event: string, _data: unknown): never { return unsupported('client whispers'); }
}

export class TezEchoPresenceChannel extends TezEchoPrivateChannel {
  get members(): ReadonlyMap<string, JsonValue> {
    return new Map([...this.subscription.members].map(([id, member]) => [id, member.user_info]));
  }
  here(callback: CallableFunction): this {
    this.register('here', callback);
    if (this.subscription.isSubscribed) this.invoke([callback], [...this.members.values()]);
    return this;
  }
  joining(callback: CallableFunction): this { return this.register('joining', callback); }
  leaving(callback: CallableFunction): this { return this.register('leaving', callback); }
}
