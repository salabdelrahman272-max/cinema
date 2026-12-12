import { packChunk, packRelay, type RelayChunk } from '@cinema/shared';

/**
 * الشير الاحتياطي: لو الاتصال المباشر بين الجهازين مش راضي يفتح
 * (شبكات موبايل وراوترات قافلة)، الصورة بتتسجل قطع صغيرة وتعدي من سيرفر الموقع.
 * متأخرة ثانية أو اتنين عن الأصل، بس شغالة على أي شبكة ومن غير TURN.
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

const PIECE = 256 * 1024;
/** لو اللي مستني يتبعت عدّى ده، النت مش ملاحق: نوقف ونبدأ بجودة أقل */
const CONGESTED = 1_500_000;
const DRAINED = 200_000;
const SLICE_MS = 250;

interface SendDeps {
  sendBinary(b: Uint8Array): boolean;
  buffered(): number;
}

/** عند اللي بيشيّر: تسجيل وإرسال لمتفرج واحد */
export class RelaySender {
  private rec: MediaRecorder | null = null;
  private stream = 0;
  private seq = 0;
  private q: Promise<void> = Promise.resolve();
  private wait: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private live = false;
  readonly mime: string;

  private constructor(
    private to: string,
    readonly sid: string,
    mime: string,
    private media: MediaStream,
    private br: number,
    private d: SendDeps,
    private onLive: () => void
  ) {
    this.mime = mime;
    this.begin();
  }

  static create(to: string, sid: string, want: string, media: MediaStream, br: number, d: SendDeps, onLive: () => void) {
    const mime = recordMime(want, media);
    return mime ? new RelaySender(to, sid, mime, media, br, d, onLive) : null;
  }

  private begin() {
    if (this.stopped) return;
    this.stream = (Math.random() * 0xffffffff) >>> 0;
    this.seq = 0;
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(this.media, {
        mimeType: this.mime,
        videoBitsPerSecond: this.br,
        audioBitsPerSecond: 128_000,
        // Chrome الجديد: صورة كاملة كل 3 ثواني
        videoKeyFrameIntervalDuration: 3000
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
    rec.onerror = () => this.restart(false);
    rec.start(SLICE_MS);
  }

  private send(bytes: Uint8Array) {
    if (this.d.buffered() > CONGESTED) return this.restart(true);
    for (let i = 0; i < bytes.byteLength || i === 0; i += PIECE) {
      const start = this.seq === 0;
      const data = packChunk({ start, stream: this.stream, seq: this.seq++, mime: this.mime, bytes: bytes.subarray(i, i + PIECE) });
      if (!this.d.sendBinary(packRelay(this.to, data))) return this.restart(false);
    }
    if (!this.live) {
      this.live = true;
      this.onLive();
    }
  }

  /** نبدأ ستريم جديد بعد ما اللي متكوم يتبعت (المتفرج بيبدأ من أول ما يوصله أوله) */
  private restart(slower: boolean) {
    const old = this.rec;
    this.rec = null;
    try {
      if (old && old.state !== 'inactive') old.stop();
    } catch {
      /* */
    }
    if (slower) this.br = Math.max(300_000, Math.round(this.br * 0.7));
    if (this.wait || this.stopped) return;
    const check = () => {
      this.wait = null;
      if (this.stopped) return;
      if (this.d.buffered() > DRAINED) this.wait = setTimeout(check, 300);
      else this.begin();
    };
    this.wait = setTimeout(check, 300);
  }

  stop() {
    this.stopped = true;
    if (this.wait) clearTimeout(this.wait);
    const r = this.rec;
    this.rec = null;
    try {
      if (r && r.state !== 'inactive') r.stop();
    } catch {
      /* */
    }
  }
}

/** عند المتفرج: بيجمع القطع ويشغلها في عنصر الفيديو */
export class RelayReceiver {
  private ms: MediaSource | null = null;
  private sb: SourceBuffer | null = null;
  private url = '';
  private queue: Uint8Array[] = [];
  private stream = -1;
  private next = 0;
  private live = false;
  private dead = false;
  private lastAt = Date.now();
  private watchdog: ReturnType<typeof setInterval>;

  constructor(
    private video: () => HTMLVideoElement,
    private onUrl: (url: string) => void,
    /** قطعة ضاعت أو التشغيل وقع: لازم نطلب من الأول */
    private onBroken: () => void,
    private onLive: () => void
  ) {
    // لو القطع وقفت فجأة بعد ما الصورة اشتغلت، نطلب من الأول
    this.watchdog = setInterval(() => {
      if (this.live && Date.now() - this.lastAt > 6000) this.broken();
    }, 2000);
  }

  get isLive() {
    return this.live;
  }

  push(c: RelayChunk) {
    if (this.dead) return;
    this.lastAt = Date.now();
    if (c.start) {
      this.reset(c.mime!);
      this.stream = c.stream;
      this.next = c.seq + 1;
    } else {
      // قطع من ستريم قديم أو قبل ما البداية توصل: نتجاهلها
      if (c.stream !== this.stream) return;
      if (c.seq !== this.next) return this.broken();
      this.next++;
    }
    this.queue.push(c.bytes);
    this.pump();
  }

  private reset(mime: string) {
    this.teardown();
    const ms = new MediaSource();
    this.ms = ms;
    this.url = URL.createObjectURL(ms);
    ms.addEventListener(
      'sourceopen',
      () => {
        if (this.ms !== ms) return;
        try {
          const sb = ms.addSourceBuffer(mime);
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
    if (!this.queue.length) return this.catchUp();
    const parts = this.queue.splice(0);
    const all = parts.length === 1 ? parts[0] : concat(parts);
    try {
      sb.appendBuffer(all);
    } catch (e) {
      if ((e as Error)?.name === 'QuotaExceededError' && sb.buffered.length) {
        this.queue.unshift(all);
        sb.remove(0, Math.max(sb.buffered.start(0) + 1, v.currentTime - 2));
      } else {
        console.warn('relay append', e);
        this.broken();
      }
    }
  }

  /** نفضل قريبين من اللايف: لو اتأخرنا أكتر من 3 ثواني نقفز */
  private catchUp() {
    const sb = this.sb;
    if (!sb?.buffered.length) return;
    const v = this.video();
    const end = sb.buffered.end(sb.buffered.length - 1);
    const start = sb.buffered.start(0);
    if (v.currentTime < start || end - v.currentTime > 3) v.currentTime = Math.max(start, end - 0.6);
    if (!this.live && end > 0) {
      this.live = true;
      this.onLive();
    }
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
    clearInterval(this.watchdog);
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
