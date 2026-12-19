import { describe, it, expect } from 'vitest';
import { buildLadder, fit, needOf, step, type LadderState } from '../../apps/web/src/features/shareLadder';

const L = buildLadder({ h: 720, fps: 30 });

describe('share ladder', () => {
  it('builds lower steps under the preset', () => {
    expect(L.map(t => t.h)).toEqual([720, 540, 432, 360, 270]);
    expect(needOf(L[0])).toBeGreaterThan(needOf(L[1]));
  });
  it('fits a 200 kbps line to the lowest steps', () => {
    expect(L[fit(L, 200)].h).toBeLessThanOrEqual(360);
  });
  it('drops once after two tight samples, then holds', () => {
    let s: LadderState = { i: 0, down: 0, up: 0, lastDown: -1e9 };
    s = step(L, s, 250, 0, 0);
    expect(s.i).toBe(0);
    s = step(L, s, 250, 0, 2000);
    expect(L[s.i].h).toBeLessThanOrEqual(360);
    const held = s.i;
    // سرعة بتتهز حوالين نفس المستوى: منطلعش
    for (let t = 4000; t < 30000; t += 2000) s = step(L, s, 400, 0, t);
    expect(s.i).toBe(held);
  });
  it('climbs one step only after 30 s quiet and 10 s of headroom', () => {
    let s: LadderState = { i: 3, down: 0, up: 0, lastDown: 0 };
    for (let t = 2000; t <= 28000; t += 2000) s = step(L, s, 5000, 0, t);
    expect(s.i).toBe(3);
    for (let t = 32000; t <= 42000; t += 2000) s = step(L, s, 5000, 0, t);
    expect(s.i).toBe(2);
  });
  it('steps down one level on heavy loss', () => {
    let s: LadderState = { i: 1, down: 0, up: 0, lastDown: -1e9 };
    s = step(L, s, 5000, 0.2, 0);
    s = step(L, s, 5000, 0.2, 2000);
    expect(s.i).toBe(2);
  });
});
