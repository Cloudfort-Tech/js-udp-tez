/**
 * Client-side tracker for reliable server->peer packets — exact port of
 * `tez-core::protocol::AckTracker`. Accumulates what has been received and
 * produces cumulative acks `(highestSeq, bitmask)` where bit `i` covers
 * `highestSeq - i`.
 */

import { ACK_WINDOW } from './wire.js';

export class AckTracker {
  private highest = 0;
  private mask = 0;

  /** Record reception of a reliable packet with the given sequence number. */
  observe(seq: number): void {
    seq >>>= 0;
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
  }

  /** The ack to send, if any reliable packet has been observed. */
  ack(): { seq: number; bitmask: number } | null {
    return this.mask !== 0 ? { seq: this.highest, bitmask: this.mask } : null;
  }

  reset(): void {
    this.highest = 0;
    this.mask = 0;
  }
}
