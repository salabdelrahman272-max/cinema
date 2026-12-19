/** سلم جودة ثابت للشير المباشر: بننزل بسرعة لما الخط يضيق، ونطلع بالراحة، عشان الصورة متفضلش تتهز */

export interface Tier {
  h: number;
  fps: number;
}

/** السرعة اللي محتاجها كل مستوى عشان فيلم يبان نضيف (kbps) */
export const needOf = (t: Tier) => Math.round((t.h * t.h * (16 / 9) * t.fps * 0.06) / 1000);

export function buildLadder(top: Tier): Tier[] {
  const low: Tier[] = [
    { h: 540, fps: 30 },
    { h: 432, fps: 24 },
    { h: 360, fps: 20 },
    { h: 270, fps: 15 }
  ];
  return [top, ...low.filter(t => t.h < top.h)];
}

export interface LadderState {
  i: number;
  down: number;
  up: number;
  lastDown: number;
}

const DOWN_AT = 0.85; // أقل من 85% من المطلوب = ضيق
const UP_AT = 1.3; // المستوى الأعلى محتاج 130% عشان نطلعله
const DOWN_AFTER = 2; // عينتين (4 ثواني)
const UP_AFTER = 5; // 5 عينات هادية (10 ثواني)
const QUIET_AFTER_DOWN = 30_000; // مبنطلعش تاني قبل 30 ثانية من آخر نزول
const BAD_LOSS = 0.08;

/** أول مستوى يناسب السرعة دي */
export function fit(ladder: Tier[], kbps: number, from = 0) {
  let i = from;
  while (i < ladder.length - 1 && needOf(ladder[i]) > kbps * DOWN_AT) i++;
  return i;
}

/** عينة كل 2 ثانية: est = السرعة المتاحة اللي المتصفح شايفها، loss = نسبة الفقد */
export function step(ladder: Tier[], s: LadderState, est: number, loss: number, now: number): LadderState {
  const cur = needOf(ladder[s.i]);
  const tight = est < cur * DOWN_AT || loss > BAD_LOSS;
  if (tight) {
    const down = s.down + 1;
    if (down < DOWN_AFTER || s.i === ladder.length - 1) return { ...s, down, up: 0 };
    // ننزل مرة واحدة للمستوى اللي يناسب، مش درجة درجة
    let i = loss > BAD_LOSS && est >= cur * DOWN_AT ? s.i + 1 : fit(ladder, est, s.i + 1);
    i = Math.min(i, ladder.length - 1);
    return { i, down: 0, up: 0, lastDown: now };
  }
  if (s.i > 0 && est > needOf(ladder[s.i - 1]) * UP_AT && now - s.lastDown > QUIET_AFTER_DOWN) {
    const up = s.up + 1;
    if (up < UP_AFTER) return { ...s, down: 0, up };
    return { i: s.i - 1, down: 0, up: 0, lastDown: s.lastDown };
  }
  return { ...s, down: 0, up: 0 };
}
