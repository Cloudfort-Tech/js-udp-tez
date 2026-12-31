import { TezChannelError, unsupported, validateEvent } from './protocol.js';
import type { ChannelFrame, JsonValue, PresenceMember } from './protocol.js';
import type { TezChannelsClient } from './client.js';

export type EventCallback = (data: JsonValue, eventId: string) => void;
export type AllEventsCallback = (event: string, data: JsonValue, eventId: string) => void;
type Callback = (...args: any[]) => void;

export class TezChannel {
  private events = new Map<string, Set<EventCallback>>();
  private all = new Set<AllEventsCallback>();
  private successes = new Set<() => void>();
  private errors = new Set<(error: TezChannelError) => void>();
  private snapshots = new Set<(members: PresenceMember[]) => void>();
  private joins = new Set<(member: PresenceMember) => void>();
  private leaves = new Set<(member: PresenceMember) => void>();
  private roster = new Map<string, PresenceMember>();
  private seen = new Set<string>();
  private ready = false;
  private memberRevision?: number;

  constructor(readonly name: string, private readonly client: TezChannelsClient) {}
  get isSubscribed(): boolean { return this.ready; }
  get members(): ReadonlyMap<string, PresenceMember> { return new Map(this.roster); }
  get revision(): number | undefined { return this.memberRevision; }

  listen(event: string, callback: EventCallback): this {
    validateEvent(event);
    if (!this.events.has(event)) this.events.set(event, new Set());
    this.events.get(event)!.add(callback);
    return this;
  }
  stopListening(event: string, callback?: EventCallback): this {
    if (callback) this.events.get(event)?.delete(callback);
    else this.events.delete(event);
    return this;
  }
  listenToAll(callback: AllEventsCallback): this { this.all.add(callback); return this; }
  stopListeningToAll(callback?: AllEventsCallback): this {
    if (callback) this.all.delete(callback); else this.all.clear();
    return this;
  }
  subscribed(callback: () => void): this {
    this.successes.add(callback);
    if (this.ready) this.invoke([callback]);
    return this;
  }
  error(callback: (error: TezChannelError) => void): this { this.errors.add(callback); return this; }
  here(callback: (members: PresenceMember[]) => void): this {
    this.requirePresence();
    this.snapshots.add(callback);
    if (this.ready) this.invoke([callback], [...this.roster.values()]);
    return this;
  }
  joining(callback: (member: PresenceMember) => void): this {
    this.requirePresence(); this.joins.add(callback); return this;
  }
  leaving(callback: (member: PresenceMember) => void): this {
    this.requirePresence(); this.leaves.add(callback); return this;
  }
  subscribe(): this { this.client.request(this); return this; }
  unsubscribe(): this { this.client.release(this); return this; }
  leave(): this { return this.unsubscribe(); }
  whisper(_event: string, _data: unknown): never { return unsupported('client whispers'); }
  listenForWhisper(_event: string, _callback: Callback): never { return unsupported('client whispers'); }
  stopListeningForWhisper(_event: string, _callback?: Callback): never { return unsupported('client whispers'); }

  /**
   * Send a client event frame on this channel.
   *
   * The Tez channels server accepts subscribe, unsubscribe, ping and pong
   * only, so against a real deployment the first call here is answered with
   * `invalid_request` and reported through `onError`; from then on the client
   * latches the refusal and this returns `false` without writing anything.
   * Broadcast from your server with `POST /v1/channels/events`, or use
   * `TezClient.sendData` for room uplink.
   *
   * @returns whether the frame was written to the socket, not whether the
   * server accepted it — delivery is never confirmed.
   */
  sendEvent(event: string, data: JsonValue): boolean {
    validateEvent(event);
    return this.client.sendClientEvent(this.name, event, data);
  }

  private requirePresence(): void {
    if (!this.name.startsWith('presence-')) throw new TezChannelError('not_presence', 'This operation requires a presence channel.', this.name);
  }
  private invoke(callbacks: Iterable<Callback>, ...args: unknown[]): void {
    for (const callback of [...callbacks]) {
      try { callback(...args); }
      catch { this.client.report(new TezChannelError('listener_error', 'A channel callback failed.', this.name)); }
    }
  }
  /** @internal */
  reset(): void {
    const notify = this.ready || this.roster.size > 0;
    this.ready = false;
    this.memberRevision = undefined;
    this.roster.clear();
    this.seen.clear();
    if (notify && this.name.startsWith('presence-')) this.invoke(this.snapshots, []);
  }
  /** @internal */
  fail(error: TezChannelError): void { this.invoke(this.errors, error); }
  /** Pusher-compatible presence change: no revision, so apply it idempotently. */
  private applyUnversioned(frame: Extract<ChannelFrame, { type: 'member_added' | 'member_removed' }>): void {
    const previous = this.roster.get(frame.user_id);
    if (frame.type === 'member_added') {
      const member = { user_id: frame.user_id, user_info: frame.user_info };
      this.roster.set(frame.user_id, member);
      if (!previous) this.invoke(this.joins, member);
    } else if (previous) {
      this.roster.delete(frame.user_id);
      this.invoke(this.leaves, previous);
    }
  }
  /** @internal */
  accept(frame: ChannelFrame): void {
    if (frame.type === 'subscribed') {
      if (this.ready) return;
      this.roster = new Map((frame.members ?? []).map(member => [member.user_id, member]));
      this.memberRevision = frame.revision;
      this.ready = true;
      if (this.name.startsWith('presence-')) this.invoke(this.snapshots, [...this.roster.values()]);
      if (this.ready) this.invoke(this.successes);
    } else if (this.ready && frame.type === 'event') {
      if (this.seen.has(frame.event_id)) return;
      this.seen.add(frame.event_id);
      if (this.seen.size > 1024) this.seen.delete(this.seen.values().next().value!);
      this.invoke(this.events.get(frame.event) ?? [], frame.data, frame.event_id);
      if (this.ready) this.invoke(this.all, frame.event, frame.data, frame.event_id);
    } else if (this.ready && (frame.type === 'member_added' || frame.type === 'member_removed')) {
      if (frame.revision === undefined) { this.applyUnversioned(frame); return; }
      if (this.memberRevision !== undefined && frame.revision <= this.memberRevision) return;
      if (this.memberRevision === undefined || frame.revision !== this.memberRevision + 1) {
        this.client.protocolFailure(new TezChannelError('presence_gap', 'Presence revision gap; a fresh snapshot is required.', this.name));
        return;
      }
      const previous = this.roster.get(frame.user_id);
      // First/last membership is authoritative on the server, never inferred per socket.
      if ((frame.type === 'member_added' && previous) || (frame.type === 'member_removed' && !previous)) {
        this.client.protocolFailure(new TezChannelError('invalid_presence', 'Inconsistent presence transition.', this.name));
        return;
      }
      this.memberRevision = frame.revision;
      if (frame.type === 'member_added') {
        const member = { user_id: frame.user_id, user_info: frame.user_info };
        this.roster.set(frame.user_id, member);
        this.invoke(this.joins, member);
      } else {
        this.roster.delete(frame.user_id);
        this.invoke(this.leaves, previous!);
      }
    }
  }
}
