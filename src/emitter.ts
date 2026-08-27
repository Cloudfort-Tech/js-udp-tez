/**
 * Minimal typed event emitter — no dependencies, no `EventTarget`
 * indirection, safe against handler mutation during dispatch.
 */

type Handler = (arg: never) => void;

export class Emitter<Events extends Record<string, unknown>> {
  private handlers = new Map<keyof Events, Set<(arg: never) => void>>();

  on<K extends keyof Events>(event: K, handler: (arg: Events[K]) => void): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler);
    return () => this.off(event, handler);
  }

  once<K extends keyof Events>(event: K, handler: (arg: Events[K]) => void): () => void {
    const off = this.on(event, (arg) => {
      off();
      handler(arg);
    });
    return off;
  }

  off<K extends keyof Events>(event: K, handler: (arg: Events[K]) => void): void {
    this.handlers.get(event)?.delete(handler as Handler);
  }

  protected emit<K extends keyof Events>(event: K, arg: Events[K]): void {
    const set = this.handlers.get(event);
    if (!set || set.size === 0) return;
    // Snapshot: handlers may unsubscribe during dispatch.
    for (const h of [...set]) (h as (arg: Events[K]) => void)(arg);
  }

  removeAllListeners(): void {
    this.handlers.clear();
  }
}
