import { describe, expect, it } from 'vitest';

import { AckTracker } from '../src/ack.js';

describe('AckTracker (port of tez-core::protocol::AckTracker)', () => {
  it('starts empty', () => {
    expect(new AckTracker().ack()).toBeNull();
  });

  it('first packet acks itself', () => {
    const t = new AckTracker();
    t.observe(5);
    expect(t.ack()).toEqual({ seq: 5, bitmask: 1 });
  });

  it('accumulates consecutive packets into a cumulative bitmask', () => {
    const t = new AckTracker();
    t.observe(1);
    t.observe(2);
    t.observe(3);
    // bit i covers highest - i: seqs 3,2,1 → 0b111.
    expect(t.ack()).toEqual({ seq: 3, bitmask: 0b111 });
  });

  it('records gaps', () => {
    const t = new AckTracker();
    t.observe(1);
    t.observe(3); // seq 2 missing
    expect(t.ack()).toEqual({ seq: 3, bitmask: 0b101 });
    t.observe(2); // late arrival fills the hole
    expect(t.ack()).toEqual({ seq: 3, bitmask: 0b111 });
  });

  it('a jump beyond the window resets the mask', () => {
    const t = new AckTracker();
    t.observe(1);
    t.observe(1 + 32); // outside the 32-wide window
    expect(t.ack()).toEqual({ seq: 33, bitmask: 1 });
  });

  it('old packets outside the window do not alter the mask', () => {
    const t = new AckTracker();
    t.observe(40);
    t.observe(1); // 39 behind: ignored
    expect(t.ack()).toEqual({ seq: 40, bitmask: 1 });
  });

  it('acks a packet too old for the bitmask on its own', () => {
    const t = new AckTracker();
    t.observe(40);
    t.observe(8); // 32 behind
    expect(t.ack(8)).toEqual({ seq: 8, bitmask: 1 });
    t.observe(9); // 31 behind: still in the bitmask
    expect(t.ack(9)).toEqual({ seq: 40, bitmask: (0x80000000 | 1) >>> 0 });
  });

  it('duplicate observations are idempotent', () => {
    const t = new AckTracker();
    t.observe(7);
    t.observe(7);
    expect(t.ack()).toEqual({ seq: 7, bitmask: 1 });
  });

  it('reset clears state', () => {
    const t = new AckTracker();
    t.observe(9);
    t.reset();
    expect(t.ack()).toBeNull();
  });

  it('treats wraparound-distance packets as stale (unsigned ordering)', () => {
    const t = new AckTracker();
    t.observe(0xffffffff);
    t.observe(0); // 4294967295 behind in unsigned terms: ignored
    expect(t.ack()).toEqual({ seq: 0xffffffff, bitmask: 1 });
  });
});
