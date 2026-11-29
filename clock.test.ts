import { describe, expect, it } from 'vitest';
import { Clock } from '../../apps/web/src/net/Clock';
import { positionAt } from '../../packages/shared/src';

/** جهازين ساعاتهم مختلفة (+3 ثواني و -2 ثانية) وواحد منهم على نت بطيء جداً */
function simulate(skew: number, upMs: number, downMs: number, jitter: number) {
  const c = new Clock();
  let server = 1_000_000;
  for (let i = 0; i < 8; i++) {
    const j1 = Math.random() * jitter, j2 = Math.random() * jitter;
    const clientSent = server + skew;
    const serverTime = server + upMs + j1;
    const received = server + upMs + j1 + downMs + j2 + skew;
    c.sample(clientSent, serverTime, received);
    server += 2000;
  }
  return { c, nowLocal: (srv: number) => srv + skew };
}

describe('Clock across devices with wrong clocks and slow networks', () => {
  it('estimates server time within the jitter even with 250ms latency and 3s clock skew', () => {
    const { c } = simulate(3000, 250, 250, 40);
    // الفرق الحقيقي بين ساعة الجهاز والسيرفر = -3000
    expect(Math.abs(c.offset - -3000)).toBeLessThan(45);
  });

  it('two partners compute the same video position', () => {
    const A = simulate(3000, 250, 250, 30);
    const B = simulate(-2000, 20, 20, 5);
    const pb = { p: true, ct: 100, at: 2_000_000 };
    const serverNow = 2_004_000;
    const posA = positionAt(pb, A.nowLocal(serverNow) + A.c.offset);
    const posB = positionAt(pb, B.nowLocal(serverNow) + B.c.offset);
    expect(Math.abs(posA - posB)).toBeLessThan(0.05);
    expect(posA).toBeCloseTo(104, 1);
  });
});
