/**
 * Client-side tracker for reliable server->peer packets — exact port of
 * `tez-core::protocol::AckTracker`. Accumulates what has been received and
 * produces cumulative acks `(highestSeq, bitmask)` where bit `i` covers
 * `highestSeq - i`.
 */

import { ACK_WINDOW } from './wire.js';

/** How many recent reliable sequence numbers are remembered for dedupe. */
const SEEN_SLOTS = 1024;

export class AckTracker {
  private highest = 0;
  private mask = 0;
  /** Slot `seq % SEEN_SLOTS` holds the last sequence number seen there (0 = none). */
  private readonly seen = new Uint32Array(SEEN_SLOTS);

  /**
   * Record reception of a reliable packet with the given sequence number.
   * Returns false when the packet was already received: the server resends
   * until it sees our ack, so a lost ack means a duplicate that must be
   * acked again but not delivered again.
   */
  observe(seq: number): boolean {
    seq >>>= 0;
    const slot = seq % SEEN_SLOTS;
    const fresh = this.seen[slot] !== seq;
    this.seen[slot] = seq;
    if (this.mask === 0) {
      this.highest = seq;
      this.mask = 1;
    } else if (seq >= this.highest) {
      const d = (seq - this.highest) >>> 0;
      this.mask = d < ACK_WINDOW ? ((this.mask << d) | 1) >>> 0 : 1;
      this.highest = seq;
    } else {
      const d = (this.highest - seq) >>> 0;
      if (d >= 1 && d < ACK_WINDOW) {
        this.mask = (this.mask | (1 << d)) >>> 0;
      }
    }
    return fresh;
  }

  /**
   * The ack to send, if any reliable packet has been observed. Pass the
   * packet just received: one too old for the bitmask is acked on its own,
   * or the server would never see it acked.
   */
  ack(received = this.highest): { seq: number; bitmask: number } | null {
    if (this.mask !== 0 && received < this.highest && this.highest - received >= ACK_WINDOW) {
      return { seq: received, bitmask: 1 };
    }
    return this.mask !== 0 ? { seq: this.highest, bitmask: this.mask } : null;
  }

  reset(): void {
    this.highest = 0;
    this.mask = 0;
    this.seen.fill(0);
  }
}
