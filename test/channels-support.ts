import type { ChannelWebSocket, ChannelAuthResponse } from '../src/channels/index.js';

export class FakeWebSocket implements ChannelWebSocket {
  static sockets: FakeWebSocket[] = [];
  readyState = 0;
  readonly sent: Record<string, any>[] = [];
  readonly listeners = new Map<string, Set<(event: any) => void>>();
  constructor(readonly url: string) { FakeWebSocket.sockets.push(this); }
  addEventListener(type: string, listener: (event: any) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: (event: any) => void): void { this.listeners.get(type)?.delete(listener); }
  emit(type: string, event: any = {}): void {
    for (const listener of [...this.listeners.get(type) ?? []]) listener(event);
  }
  open(socketId = 'socket-1'): void {
    this.readyState = 1;
    this.emit('open');
    this.frame({ type: 'welcome', socket_id: socketId });
  }
  frame(frame: Record<string, unknown>): void { this.raw(JSON.stringify({ v: 1, ...frame })); }
  raw(data: unknown): void { this.emit('message', { data }); }
  send(data: string): void {
    if (this.readyState !== 1) throw new Error('Socket not open');
    this.sent.push(JSON.parse(data));
  }
  close(): void { this.readyState = 3; this.emit('close'); }
}
export function grant(): {
  promise: Promise<ChannelAuthResponse>;
  resolve: (value: ChannelAuthResponse) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: ChannelAuthResponse) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ChannelAuthResponse>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}
