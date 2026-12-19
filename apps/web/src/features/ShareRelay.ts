import { packChunk, packRelay, type RelayChunk } from '@cinema/shared';

/**
 * الشير الاحتياطي: لو الاتصال المباشر بين الجهازين مش راضي يفتح
 * (شبكات موبايل وراوترات قافلة)، الصورة بتتسجل قطع صغيرة وتعدي من سيرفر الموقع.
 *
 * عشان مايعلقش:
 * - اللي بيشيّر بيقيس سرعة الرفع عنده وبيغير الجودة (الدقة والفريمات والبتريت) على قدها
 * - لو النت اتخنق بيرمي الصور القديمة بدل ما يكومها
 * - المتفرج عنده مخزن صغير (حوالي ثانية ونص) بيمتص تقطيع النت، وبيسرّع أو يبطّأ التشغيل
 *   شوية صغيرين عشان يفضل قريب من اللايف من غير قفزات
 * - تغيير الجودة بيكمل على نفس الفيديو عند المتفرج من غير ما الصورة تقف
 */

/** أنواع الفيديو بالترتيب: vp8 أخف على جهاز اللي بيشيّر */
const MIMES = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus'];

/** النوع اللي جهازي يقدر يشغله، أو null لو المتصفح مش بيدعم الطريقة دي */
export function playableMime(): string | null {
  const MS = (window as unknown as { MediaSource?: typeof MediaSource }).MediaSource;
  if (!MS?.isTypeSupported) return null;
  return MIMES.find(m => MS.isTypeSupported(m)) ?? null;
}

/** النوع اللي هسجل بيه: زي ما المتفرج طلب، ومن غير صوت لو الشير مفيهوش صوت */
function recordMime(want: string, media: MediaStream): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  const audio = media.getAudioTracks().length > 0;
  const fix = (m: string) => (audio ? m : m.replace(/,opus$/, ''));
  for (const m of [want, ...MIMES].map(fix)) if (MediaRecorder.isTypeSupported(m)) return m;
  return null;
}

/** درجات الجودة من الأعلى للأقل */
export const RELAY_TIERS = [
  { br: 2_200_000, h: 720, fps: 30 },
  { br: 1_500_000, h: 720, fps: 30 },
  { br: 1_000_000, h: 540, fps: 30 },
  { br: 700_000, h: 432, fps: 25 },
  { br: 450_000, h: 360, fps: 24 },
  { br: 280_000, h: 288, fps: 20 },
  { br: 160_000, h: 240, fps: 15 }
] as const;

const PIECE = 256 * 1024;
const SLICE_MS = 200;

/** لو فاضي المدة دي كلها نجرب درجة أعلى */
const UPGRADE_AFTER = 20_000;

interface SendDeps {
  sendBinary(b: Uint8Array): boolean;
  buffered(): number;
}

/** عند اللي بيشيّر: تسجيل وإرسال لمتفرج واحد */
export class RelaySender {
  private rec: MediaRecorder | null = null;
  private media: MediaStream;
  private stream = 0;
  private seq = 0;
  private gen = 0;
  private q: Promise<void> = Promise.resolve();
  private stopped = false;
  private live = false;
  private tier: number;
  private top: number;
  private paused = false;
  private monitor: ReturnType<typeof setInterval>;
  private lastChange = 0;
  private calmSince = Date.now();
  private sent = 0;
  private lastSent = 0;
  private lastBuf = 0;
  private lastAt = Date.now();
  /** سرعة التوصيل الفعلية لحد المتفرج بالبايت في الثانية (بتتقاس لما النت يبقى مزنوق) */
  private uplink = 0;
  /** كل قطعة اتبعتت ومجموع البايتات لحد آخرها، عشان نعرف وصل قد إيه من تأكيدات المتفرج */
  private log: { s: number; q: number; total: number }[] = [];
  private acked = 0;
  private lastAcked = 0;
  /** البايتات اللي الإنكودر بيطلعها فعلاً في الثانية */
  private prod = 0;
  /** الدرجة اللي هنرجع بيها بعد ما النت يفضى */
  private target = 0;
  readonly mime: string;

  private constructor(
    private to: string,
    readonly sid: string,
    mime: string,
    src: MediaStream,
    maxBr: number,
    private d: SendDeps,
    private onLive: (label: string) => void
  ) {
    this.mime = mime;
    // نسخة خاصة بالشير ده عشان نصغّر الصورة من غير ما نأثر على الباقي
    this.media = new MediaStream(src.getTracks().map(t => t.clone()));
    const top = RELAY_TIERS.findIndex(t => t.br <= maxBr);
    this.top = top < 0 ? RELAY_TIERS.length - 1 : top;
    // نبدأ بجودة متوسطة ونطلع لو النت شايل، أحسن ما نبدأ عالي ونقطّع
    this.tier = Math.max(this.top, 2);
    this.target = this.tier;
    this.monitor = setInterval(() => this.check(), 500);
    void this.begin();
  }

  static create(to: string, sid: string, want: string, media: MediaStream, maxBr: number, d: SendDeps, onLive: (label: string) => void) {
    const mime = recordMime(want, media);
    return mime ? new RelaySender(to, sid, mime, media, maxBr, d, onLive) : null;
  }

  get label() {
    return `${RELAY_TIERS[this.tier].h}p`;
  }

  private async begin() {
    const g = ++this.gen;
    const t = RELAY_TIERS[this.tier];
    for (const v of this.media.getVideoTracks()) {
      v.contentHint = 'motion';
      await v.applyConstraints({ height: { ideal: t.h, max: t.h }, frameRate: { ideal: t.fps, max: t.fps } }).catch(() => {});
    }
    if (g !== this.gen || this.stopped || this.paused) return;
    this.stream = (Math.random() * 0xffffffff) >>> 0;
    this.seq = 0;
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(this.media, {
        mimeType: this.mime,
        videoBitsPerSecond: t.br,
        audioBitsPerSecond: 128_000,
        // Chrome الجديد: صورة كاملة كل ثانيتين
        videoKeyFrameIntervalDuration: 2000
      } as MediaRecorderOptions);
    } catch (e) {
      console.warn('relay rec', e);
      return;
    }
    this.rec = rec;
    const id = this.stream;
    rec.ondataavailable = e => {
      if (this.rec !== rec || !e.data.size) return;
      const blob = e.data;
      // القراية async، فبنرتبها عشان القطع متتلخبطش
      this.q = this.q.then(async () => {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (this.rec === rec && this.stream === id) this.send(bytes);
      });
    };
    rec.onerror = () => {
      if (this.rec === rec) this.switchTo(this.tier);
    };
    rec.start(SLICE_MS);
  }

  private send(bytes: Uint8Array) {
    for (let i = 0; i < bytes.byteLength; i += PIECE) {
      const start = this.seq === 0;
      const data = packChunk({ start, stream: this.stream, seq: this.seq++, mime: this.mime, bytes: bytes.subarray(i, i + PIECE) });
      const out = packRelay(this.to, data);
      if (!this.d.sendBinary(out)) {
        // الاتصال بالسيرفر وقع: نبدأ ستريم جديد أول ما يرجع
        this.halt();
        this.paused = true;
        return;
      }
      this.sent += out.byteLength;
      this.log.push({ s: this.stream, q: this.seq - 1, total: this.sent });
      if (this.log.length > 3000) this.log.splice(0, 1000);
    }
    if (!this.live) {
      this.live = true;
      this.onLive(this.label);
    }
  }

  /** المتفرج بيأكد آخر قطعة وصلته */
  ack(s: number, q: number) {
    const i = this.log.findIndex(e => e.s === s && e.q === q);
    if (i < 0) return;
    this.acked = Math.max(this.acked, this.log[i].total);
    this.log.splice(0, i + 1);
  }

  /** كل نص ثانية: نقيس النت شايل قد إيه ونقرر الجودة */
  private check() {
    if (this.stopped) return;
    const now = Date.now();
    const dt = Math.max(0.2, (now - this.lastAt) / 1000);
    // اللي لسه ماوصلش للمتفرج: سواء عندي أو في النص أو عند نته هو
    const inflight = this.live ? this.sent - this.acked : 0;
    const buf = Math.max(this.d.buffered(), inflight);
    const delivered = (this.acked - this.lastAcked) / dt;
    const produced = (this.sent - this.lastSent) / dt;
    const t = RELAY_TIERS[this.tier];
    const nominal = (t.br + 128_000) / 8;
    // الإنكودر ساعات بيطلع أكتر من المطلوب (صورة مليانة تفاصيل)، فبنحسب باللي طالع فعلاً
    if (!this.paused && produced > 0 && now - this.lastChange > 2000) this.prod = this.prod ? this.prod * 0.6 + produced * 0.4 : produced;
    const rate = Math.max(nominal, this.prod);
    // سرعة التوصيل الحقيقية بتتقاس بس لما فيه حاجة مستنية
    if (this.lastBuf > rate * 0.4 && delivered > 0) this.uplink = this.uplink ? this.uplink * 0.6 + delivered * 0.4 : delivered;
    this.lastAcked = this.acked;
    this.lastSent = this.sent;
    this.lastBuf = buf;
    this.lastAt = now;
    // للتشخيص من الكونسول
    (globalThis as { __relay?: unknown }).__relay = {
      tier: this.label,
      buf,
      kbps: Math.round((this.uplink * 8) / 1000),
      out: Math.round((this.prod * 8) / 1000),
      paused: this.paused
    };

    /** متأخرين كام ثانية عن اللي النت يقدر يوصله */
    const behind = buf / rate;
    if (this.paused) {
      if (buf < Math.max(40_000, rate * 0.3)) {
        this.paused = false;
        this.switchTo(this.target);
      }
      return;
    }
    if (behind > 2 && buf > 250_000) {
      // النت واقف: نوقف التسجيل ونرمي اللي فات بدل ما نكومه، ونرجع بجودة تناسبه
      this.target = this.fitTier(this.tier + 1);
      this.halt();
      this.paused = true;
      this.calmSince = now;
      return;
    }
    if (behind > 0.8 && buf > 100_000) {
      this.calmSince = now;
      if (now - this.lastChange > 1500 && this.tier < RELAY_TIERS.length - 1) this.switchTo(this.fitTier(this.tier + 1));
      return;
    }
    if (behind > 0.35) {
      this.calmSince = now;
      return;
    }
    // النت مرتاح بقاله شوية: نجرب درجة أعلى لو المقاس بيقول إنها هتعدي
    const up = this.tier - 1;
    if (up >= this.top && now - this.calmSince > UPGRADE_AFTER && now - this.lastChange > UPGRADE_AFTER) {
      this.calmSince = now;
      if (!this.uplink || this.need(up) < this.uplink * 8 * 0.85) this.switchTo(up);
    }
  }

  /** البتريت اللي الدرجة دي هتحتاجه فعلاً (بالبت) */
  private need(i: number) {
    const t = RELAY_TIERS[this.tier];
    const over = this.prod ? Math.min(4, Math.max(1, (this.prod * 8) / (t.br + 128_000))) : 1;
    return RELAY_TIERS[i].br * over + 140_000;
  }

  /** درجة min أو أقل، لو سرعة التوصيل المقاسة مش هتشيلها */
  private fitTier(min: number) {
    let i = Math.min(min, RELAY_TIERS.length - 1);
    if (this.uplink) while (i < RELAY_TIERS.length - 1 && this.need(i) > this.uplink * 8 * 0.8) i++;
    return i;
  }

  private halt() {
    this.gen++;
    const old = this.rec;
    this.rec = null;
    try {
      if (old && old.state !== 'inactive') old.stop();
    } catch {
      /* */
    }
  }

  /** ستريم جديد بالجودة الجديدة، والمتفرج بيكمّله على نفس الفيديو */
  private switchTo(tier: number) {
    this.halt();
    const from = RELAY_TIERS[this.tier].br + 128_000;
    this.prod *= (RELAY_TIERS[tier].br + 128_000) / from;
    this.tier = tier;
    this.lastChange = Date.now();
    if (this.live) this.onLive(this.label);
    void this.begin();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.monitor);
    this.halt();
    this.media.getTracks().forEach(t => t.stop());
  }
}

/** المتفرج بيحاول يفضل متأخر بالقدر ده عن اللايف: كفاية يمتص تقطيع النت */
const TARGET = 1.4;
/** متأخر أكتر من كده: نقفز */
const JUMP = 5;
/** بعد ما الصورة تقف لأن البيانات خلصت، نستنى القدر ده يتجمع قبل ما نكمل */
const RESUME = 0.8;

interface Piece {
  bytes: Uint8Array;
  /** أول قطعة في ستريم جديد بنفس النوع (الجودة اتغيرت) */
  init: boolean;
}

/** عند المتفرج: بيجمع القطع ويشغلها في عنصر الفيديو */
export class RelayReceiver {
  private ms: MediaSource | null = null;
  private sb: SourceBuffer | null = null;
  private mime = '';
  private url = '';
  private queue: Piece[] = [];
  private stream = -1;
  private next = 0;
  private live = false;
  private dead = false;
  private holding = true;
  private lastAt = Date.now();
  private got: { s: number; q: number } | null = null;
  private sentAck = '';
  private timer: ReturnType<typeof setInterval>;
  private onWaiting = () => {
    // البيانات خلصت: نوقف لحظة لحد ما يتجمع شوية بدل التقطيع
    if (this.live && !this.dead) this.hold();
  };

  constructor(
    private video: () => HTMLVideoElement,
    private onUrl: (url: string) => void,
    /** قطعة ضاعت أو التشغيل وقع: لازم نطلب من الأول */
    private onBroken: () => void,
    /** أول مرة الصورة تجهز للتشغيل */
    private onLive: () => void,
    /** آخر قطعة وصلت، بيتبعت للي بيشيّر */
    private onAck: (s: number, q: number) => void = () => {}
  ) {
    this.timer = setInterval(() => this.tick(), 250);
  }

  get isLive() {
    return this.live;
  }

  push(c: RelayChunk) {
    if (this.dead) return;
    this.lastAt = Date.now();
    if (c.start) {
      const same = !!this.sb && this.ms?.readyState === 'open' && c.mime === this.mime;
      if (!same) this.reset(c.mime!);
      this.stream = c.stream;
      this.next = c.seq + 1;
      this.queue.push({ bytes: c.bytes, init: same });
    } else {
      // قطع من ستريم قديم أو قبل ما البداية توصل: نتجاهلها
      if (c.stream !== this.stream) return;
      if (c.seq !== this.next) return this.broken();
      this.next++;
      this.queue.push({ bytes: c.bytes, init: false });
    }
    this.got = { s: c.stream, q: c.seq };
    this.pump();
  }

  private reset(mime: string) {
    this.teardown();
    this.mime = mime;
    this.holding = true;
    const ms = new MediaSource();
    this.ms = ms;
    this.url = URL.createObjectURL(ms);
    const v = this.video();
    v.removeEventListener('waiting', this.onWaiting);
    v.addEventListener('waiting', this.onWaiting);
    ms.addEventListener(
      'sourceopen',
      () => {
        if (this.ms !== ms) return;
        try {
          const sb = ms.addSourceBuffer(mime);
          // الوقت بيكمل ورا بعضه حتى لو الجودة اتغيرت في النص
          sb.mode = 'sequence';
          sb.addEventListener('updateend', () => this.pump());
          sb.addEventListener('error', () => this.broken());
          this.sb = sb;
          this.pump();
        } catch (e) {
          console.warn('relay sb', e);
          this.broken();
        }
      },
      { once: true }
    );
    this.onUrl(this.url);
  }

  private pump() {
    const sb = this.sb;
    if (!sb || sb.updating || this.ms?.readyState !== 'open') return;
    const v = this.video();
    // نشيل القديم عشان الذاكرة متتمليش
    if (sb.buffered.length && v.currentTime - sb.buffered.start(0) > 30) {
      sb.remove(0, v.currentTime - 10);
      return;
    }
    if (!this.queue.length) return;
    // ستريم جديد: نبدأ قراية من أوله، والوقت يكمل من مكانه
    let n = 0;
    if (this.queue[0].init) {
      try {
        sb.abort();
      } catch {
        /* */
      }
      n = 1;
    }
    while (n < this.queue.length && !this.queue[n].init) n++;
    const parts = this.queue.splice(0, Math.max(1, n));
    const all = parts.length === 1 ? parts[0].bytes : concat(parts.map(p => p.bytes));
    try {
      sb.appendBuffer(all);
    } catch (e) {
      if ((e as Error)?.name === 'QuotaExceededError' && sb.buffered.length) {
        this.queue.unshift({ bytes: all, init: false });
        sb.remove(0, Math.max(sb.buffered.start(0) + 1, v.currentTime - 2));
      } else {
        console.warn('relay append', e);
        this.broken();
      }
    }
  }

  private hold() {
    this.holding = true;
    const v = this.video();
    if (!v.paused) v.pause();
  }

  /** كل ربع ثانية: نضبط المسافة عن اللايف */
  private tick() {
    if (this.dead) return;
    if (this.got) {
      const k = `${this.got.s}:${this.got.q}`;
      if (k !== this.sentAck) {
        this.sentAck = k;
        this.onAck(this.got.s, this.got.q);
      }
    }
    if (this.live && Date.now() - this.lastAt > 6000) return this.broken();
    const sb = this.sb;
    // للتشخيص في الاختبارات بس
    (globalThis as { __relayRx?: unknown }).__relayRx = {
      got: this.got,
      ranges: sb?.buffered.length ?? -1,
      end: sb?.buffered.length ? sb.buffered.end(sb.buffered.length - 1) : 0,
      t: this.video().currentTime,
      live: this.live,
      q: this.queue.length,
    };
    if (!sb?.buffered.length) return;
    const v = this.video();
    const end = sb.buffered.end(sb.buffered.length - 1);
    const start = sb.buffered.start(0);
    if (v.currentTime < start) v.currentTime = start;
    let lag = end - v.currentTime;
    if (lag > JUMP) {
      v.currentTime = Math.max(start, end - TARGET);
      lag = TARGET;
    }
    if (this.holding) {
      if (lag < (this.live ? RESUME : TARGET)) return;
      this.holding = false;
      if (!this.live) {
        this.live = true;
        this.onLive();
      } else v.play().catch(() => {});
      return;
    }
    // نسرّع أو نبطّأ شوية صغيرين (الصوت بيفضل طبيعي) بدل القفز
    const rate = lag > TARGET + 1.2 ? 1.12 : lag > TARGET + 0.5 ? 1.05 : lag < TARGET - 0.7 ? 0.95 : 1;
    if (v.playbackRate !== rate) v.playbackRate = rate;
  }

  private broken() {
    if (this.dead) return;
    this.stream = -1;
    this.queue = [];
    this.onBroken();
  }

  private teardown() {
    this.sb = null;
    this.queue = [];
    if (this.ms?.readyState === 'open') {
      try {
        this.ms.endOfStream();
      } catch {
        /* */
      }
    }
    this.ms = null;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = '';
  }

  dispose() {
    this.dead = true;
    clearInterval(this.timer);
    const v = this.video();
    v.removeEventListener('waiting', this.onWaiting);
    if (v.playbackRate !== 1) v.playbackRate = 1;
    this.teardown();
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.byteLength, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}
