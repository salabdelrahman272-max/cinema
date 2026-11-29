import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncEngine } from '../../apps/web/src/sync/SyncEngine';
import type { Player } from '../../apps/web/src/players/types';
import type { ClientMessage, Playback } from '../../packages/shared/src';

class FakePlayer implements Player {
  kind: 'yt' | 'html' = 'html';
  ready = true;
  t = 0;
  isPlaying = false;
  buf = false;
  r = 1;
  seeks: number[] = [];
  time() { return this.t; }
  playing() { return this.isPlaying; }
  buffering() { return this.buf; }
  stuck() { return false; }
  play() { this.isPlaying = true; }
  pause() { this.isPlaying = false; }
  seek(t: number) { this.t = t; this.seeks.push(t); }
  rate(r: number) { this.r = r; }
  setVolume() {}
  destroy() {}
}

let now = 100_000, mono = 0;
const sent: ClientMessage[] = [];
const mk = () => new SyncEngine({ myUid: 'me000000', send: m => sent.push(m), serverNow: () => now, mono: () => mono, onWaiting: () => {}, onBlocked: () => {} });
const pb = (o: Partial<Playback>): Playback => ({ p: true, ct: 0, at: now, by: 'them0000', rev: 1, ...o });

beforeEach(() => { vi.useFakeTimers(); sent.length = 0; now = 100_000; mono = 0; });
afterEach(() => vi.useRealTimers());

describe('SyncEngine', () => {
  it('joins mid-video at the right position from the server snapshot', () => {
    const e = mk(), p = new FakePlayer();
    p.ready = false;
    e.attach(p, pb({ ct: 50, at: now - 4000 }));
    p.ready = true;
    e.onReady();
    expect(p.isPlaying).toBe(true);
    expect(p.seeks[0]).toBeCloseTo(54.12, 1);
  });

  it('pauses and aligns when partner pauses', () => {
    const e = mk(), p = new FakePlayer();
    e.attach(p, null); p.isPlaying = true; p.t = 30;
    e.onRemotePlayback(pb({ p: false, ct: 31, rev: 2 }), false);
    expect(p.isPlaying).toBe(false);
    expect(p.t).toBe(31);
  });

  it('corrects small drift by speeding up gently instead of jumping', () => {
    const e = mk(), p = new FakePlayer();
    e.attach(p, null); p.isPlaying = true; p.t = 20;
    e.onRemotePlayback(pb({ ct: 20.3, rev: 3 }), true);
    expect(p.seeks.length).toBe(0);
    expect(p.r).toBeGreaterThan(1);
    expect(p.r).toBeLessThanOrEqual(1.08);
    vi.advanceTimersByTime(5000);
    expect(p.r).toBe(1);
  });

  it('jumps when drift is large', () => {
    const e = mk(), p = new FakePlayer();
    e.attach(p, null); p.isPlaying = true; p.t = 20;
    e.onRemotePlayback(pb({ ct: 25, rev: 4 }), false);
    expect(p.seeks.at(-1)).toBeCloseTo(25.12, 2);
  });

  it('does not echo programmatic changes back to the partner', () => {
    const e = mk(), p = new FakePlayer();
    e.attach(p, null);
    e.onRemotePlayback(pb({ ct: 10, rev: 5 }), false);
    sent.length = 0;
    e.onLocal('play'); // الحدث اللي المشغل بيطلعه بعد تشغيلنا إحنا
    expect(sent.filter(m => m.t === 'pb').length).toBe(0);
    mono += 2000;
    e.onLocal('pause'); // ده من المستخدم فعلاً
    expect(sent.filter(m => m.t === 'pb').length).toBe(1);
  });

  it('becomes leader on local action and sends heartbeats', () => {
    const e = mk(), p = new FakePlayer();
    e.attach(p, null); p.isPlaying = true;
    mono = 5000; e.onLocal('play');
    sent.length = 0;
    vi.advanceTimersByTime(7600);
    expect(sent.filter(m => m.t === 'pb' && m.hb).length).toBe(3);
  });

  it('waits for a buffering partner then resumes', () => {
    const e = mk(), p = new FakePlayer();
    e.attach(p, null); p.isPlaying = true; p.t = 40;
    e.onRemoteBuffer(true);
    expect(p.isPlaying).toBe(false);
    e.onRemotePlayback(pb({ ct: 40, rev: 9 }), true); // heartbeat أثناء الانتظار يتجاهل
    expect(p.isPlaying).toBe(false);
    e.onRemoteBuffer(false);
    e.onRemotePlayback(pb({ ct: 40, rev: 10 }), false);
    expect(p.isPlaying).toBe(true);
  });

  it('reports own buffering only if it lasts', () => {
    const e = mk(), p = new FakePlayer();
    e.attach(p, null); p.isPlaying = true; p.buf = true;
    mono = 10_000;
    e.onBufferStart();
    vi.advanceTimersByTime(500); p.buf = false; e.onBufferEnd();
    expect(sent.some(m => m.t === 'buf')).toBe(false);
    p.buf = true; e.onBufferStart(); vi.advanceTimersByTime(1000);
    expect(sent.some(m => m.t === 'buf' && m.on)).toBe(true);
  });
});
