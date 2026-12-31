export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface PresenceMember { user_id: string; user_info: JsonValue }
export type ConnectionStatus = 'connected' | 'disconnected' | 'connecting' | 'reconnecting' | 'failed';
export type ChannelFrame =
  | { v: 1; type: 'welcome'; socket_id: string }
  | { v: 1; type: 'subscribed'; channel: string; members?: PresenceMember[]; revision?: number }
  | { v: 1; type: 'unsubscribed'; channel: string }
  | { v: 1; type: 'event'; channel: string; event: string; data: JsonValue; event_id: string }
  | { v: 1; type: 'member_added'; channel: string; user_id: string; user_info: JsonValue; revision?: number }
  | { v: 1; type: 'member_removed'; channel: string; user_id: string; revision?: number }
  | { v: 1; type: 'error'; code: string; message: string; channel?: string }
  | { v: 1; type: 'ping' }
  | { v: 1; type: 'pong' };

export class TezChannelError extends Error {
  constructor(public readonly code: string, message: string, public readonly channel?: string) {
    super(message);
    this.name = 'TezChannelError';
  }
}

export function unsupported(feature: string): never {
  throw new TezChannelError('unsupported', `Tez channels do not support ${feature}.`);
}

export function validateChannel(name: string): void {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(name)) {
    throw new TezChannelError('invalid_channel', 'Channel names must contain 1–200 ASCII letters, digits, or ._:-.');
  }
  if (name.startsWith('private-encrypted-')) unsupported('encrypted channels');
}

const encoder = new TextEncoder();
function text(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && encoder.encode(value).length <= limit
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
    && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
}
export function validateEvent(event: string): void {
  if (!text(event, 200)) throw new TezChannelError('invalid_event', 'Event names must contain 1–200 UTF-8 bytes without control characters.');
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function json(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(json);
  return record(value) && Object.values(value).every(json);
}

// Validate the complete frame before any connection or roster state is changed.
export function parseFrame(data: unknown): ChannelFrame {
  const bad = () => new TezChannelError('invalid_frame', 'Invalid Tez channel frame.');
  try {
    if (typeof data !== 'string') throw bad();
    const frame: unknown = JSON.parse(data);
    if (!record(frame)) throw bad();

    // Pusher-compatible format: {"event":"pusher:...","data":"...","channel":"..."}
    if (typeof frame.event === 'string' && !('type' in frame)) {
      return normalizePusherFrame(frame);
    }

    if (frame.v !== 1 || typeof frame.type !== 'string') throw bad();
    if ('channel' in frame) validateChannel(frame.channel as string);
    switch (frame.type) {
      case 'welcome':
        if (!text(frame.socket_id, 200)) throw bad();
        break;
      case 'ping': case 'pong': break;
      case 'error':
        if (!text(frame.code, 200) || typeof frame.message !== 'string' || frame.message.length > 4096) throw bad();
        break;
      case 'unsubscribed':
        if (typeof frame.channel !== 'string') throw bad();
        break;
      case 'subscribed': {
        if (typeof frame.channel !== 'string') throw bad();
        if (frame.revision !== undefined && !revision(frame.revision)) throw bad();
        if (frame.channel.startsWith('presence-') && (!Array.isArray(frame.members) || !revision(frame.revision))) throw bad();
        if (frame.members !== undefined) {
          if (!Array.isArray(frame.members)) throw bad();
          const ids = new Set<string>();
          for (const member of frame.members) {
            if (!record(member) || !text(member.user_id, 128) || !json(member.user_info) || ids.has(member.user_id)) throw bad();
            ids.add(member.user_id);
          }
        }
        break;
      }
      case 'event':
        if (typeof frame.channel !== 'string' || !text(frame.event, 200) || !text(frame.event_id, 200) || !json(frame.data)) throw bad();
        break;
      case 'member_added': case 'member_removed':
        if (typeof frame.channel !== 'string' || !frame.channel.startsWith('presence-') || !text(frame.user_id, 128) || !revision(frame.revision)) throw bad();
        if (frame.type === 'member_added' && !json(frame.user_info)) throw bad();
        break;
      default: throw bad();
    }
    return frame as ChannelFrame;
  } catch {
    // Never include raw input, signed grants, or parser details in surfaced errors.
    throw bad();
  }
}

/**
 * Normalize Pusher-compatible frames to Tez native format. Pusher presence
 * frames carry no revision, so `revision` stays undefined there.
 */
function normalizePusherFrame(frame: Record<string, unknown>): ChannelFrame {
  const event = frame.event as string;
  const channel = (frame.channel as string) || '';
  const rawData = frame.data;
  let parsedData: JsonValue = rawData as JsonValue;
  if (typeof rawData === 'string') {
    try { parsedData = JSON.parse(rawData); } catch { parsedData = rawData; }
  }

  switch (event) {
    case 'pusher:connection_established': {
      let socketId = '';
      if (typeof parsedData === 'object' && parsedData !== null && typeof (parsedData as any).socket_id === 'string') {
        socketId = (parsedData as any).socket_id;
      }
      if (!text(socketId, 200)) throw new TezChannelError('invalid_frame', 'Pusher welcome without a socket_id.');
      return { v: 1, type: 'welcome', socket_id: socketId };
    }
    case 'pusher:error': {
      let msg = 'Pusher error';
      let code = 'pusher_error';
      if (typeof parsedData === 'object' && parsedData !== null) {
        if (typeof (parsedData as any).message === 'string') msg = (parsedData as any).message;
        if (typeof (parsedData as any).code === 'string') code = (parsedData as any).code;
      }
      return { v: 1, type: 'error', code, message: msg, channel: channel || undefined };
    }
    case 'pusher:ping':
      return { v: 1, type: 'ping' };
    case 'pusher:pong':
      return { v: 1, type: 'pong' };
    case 'pusher_internal:subscription_succeeded': {
      if (channel) validateChannel(channel);
      let members: PresenceMember[] | undefined;
      if (channel.startsWith('presence-') && typeof parsedData === 'object' && parsedData !== null) {
        const pres = (parsedData as any).presence;
        if (pres && typeof pres === 'object') {
          members = [];
          const hash = pres.hash || {};
          if (typeof hash === 'object' && hash !== null) {
            for (const [userId, userInfo] of Object.entries(hash)) {
              members.push({ user_id: userId, user_info: userInfo as JsonValue });
            }
          }
        }
      }
      return { v: 1, type: 'subscribed', channel, members };
    }
    case 'pusher_internal:member_added': {
      if (channel) validateChannel(channel);
      let userId = '';
      let userInfo: JsonValue = null;
      if (typeof parsedData === 'object' && parsedData !== null) {
        userId = (parsedData as any).user_id || '';
        userInfo = ((parsedData as any).user_info ?? null) as JsonValue;
      }
      return { v: 1, type: 'member_added', channel, user_id: userId, user_info: userInfo };
    }
    case 'pusher_internal:member_removed': {
      if (channel) validateChannel(channel);
      let userId = '';
      if (typeof parsedData === 'object' && parsedData !== null) {
        userId = (parsedData as any).user_id || '';
      }
      return { v: 1, type: 'member_removed', channel, user_id: userId };
    }
    default: {
      // Custom event
      if (channel) validateChannel(channel);
      return { v: 1, type: 'event', channel, event, data: parsedData, event_id: `p:${Date.now()}:${Math.random().toString(36).slice(2, 8)}` };
    }
  }
}
