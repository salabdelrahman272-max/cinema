import { newId, type ClientMessage, type RtcSignal } from '@cinema/shared';

export const SHARE_QUALITY = {
  eco: { h: 480, fps: 30, br: 1_200_000 },
  hd: { h: 720, fps: 30, br: 2_500_000 },
  smooth: { h: 720, fps: 60, br: 4_000_000 },
  fhd: { h: 1080, fps: 30, br: 5_000_000 }
} as const;
export type ShareQuality = keyof typeof SHARE_QUALITY;

interface Deps {
  send(m: ClientMessage): void;
  ice(): Promise<RTCConfiguration>;
  quality(): ShareQuality;
  onRemoteStream(s: MediaStream | null): void;
  onLocalEnded(): void;
  onState?(s: string): void;
  /** كل المحاولات فشلت */
  onGiveUp?(): void;
  /** حالة الشير عند كل واحد بيتفرج (عند اللي بيشيّر) */
  onOutState?(uid: string, state: string): void;
}

/** نوع مرشح ICE: host / srflx / relay */
const candType = (c: string | undefined) => /\btyp (\w+)/.exec(c || '')?.[1] || '';

/** كام مرة نطلب الشير قبل ما نستسلم، وقد إيه نستنى الاتصال وهو بيحاول */
const MAX_TRIES = 6;
const ASK_EVERY = 7000;
const CONNECTING_GRACE = 20000;

interface Link {
  pc: RTCPeerConnection;
  sid: string;
  queue: RTCIceCandidateInit[];
  ready: boolean;
}

/** صوت ستيريو بجودة عالية بدل صوت المكالمات العادي */
const stereo = (sdp: string) =>
  sdp.replace(/a=fmtp:(\d+) ([^\r\n]*useinbandfec=1[^\r\n]*)/g, (m, pt, rest) =>
    rest.includes('stereo=1') ? m : `a=fmtp:${pt} ${rest};stereo=1;sprop-stereo=1;maxaveragebitrate=192000`
  );

/**
 * شير الشاشة بـ WebRTC. الإشارات بتعدي من السيرفر بتاعنا،
 * والصورة بتروح مباشرة (أو عن طريق TURN لو الشبكة صعبة).
 */
export class ScreenShare {
  private stream: MediaStream | null = null;
  /** رقم آخر offer لكل واحد، عشان لو طلبين وصلوا ورا بعض القديم يقف */
  private gen = new Map<string, number>();
  private out = new Map<string, Link>(); // اللي بشيّر لهم
  private inLink: Link | null = null; // اللي بتفرج عليه
  private watching: string | null = null;
  private wantTimer: ReturnType<typeof setTimeout> | null = null;
  private wantTries = 0;
  /** مرشحات ICE اللي وصلت قبل الـ offer نفسه */
  private early = new Map<string, RTCIceCandidateInit[]>();
  /** للتشخيص: أنواع الطرق اللي اتجربت عند المتفرج */
  private diagLocal = new Set<string>();
  private diagRemote = new Set<string>();

  constructor(private d: Deps) {}

  get sharing() {
    return !!this.stream;
  }
  get localStream() {
    return this.stream;
  }

  /* ================= أنا اللي بشيّر ================= */

  async start(): Promise<MediaStream | null> {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('unsupported');
    const q = SHARE_QUALITY[this.d.quality()];
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: q.fps, max: q.fps }, height: { ideal: q.h, max: q.h } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        // @ts-expect-error خيارات Chrome
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
        systemAudio: 'include'
      });
    } catch (e) {
      // لو المتصفح رفض الإعدادات نفسها، نجرب أبسط طلب
      const n = (e as Error)?.name;
      if (n !== 'TypeError' && n !== 'OverconstrainedError' && n !== 'NotSupportedError') throw e;
      s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    }
    this.stopSharing(false);
    this.unwatch();
    this.stream = s;
    for (const t of s.getVideoTracks()) {
      t.contentHint = 'motion';
      t.addEventListener('ended', () => {
        if (this.stream === s) {
          this.stopSharing(true);
          this.d.onLocalEnded();
        }
      });
    }
    return s;
  }

  stopSharing(notify: boolean) {
    for (const [uid, l] of this.out) {
      if (notify) this.d.send({ t: 'rtc', to: uid, d: { type: 'bye', sid: l.sid } });
      l.pc.close();
    }
    this.out.clear();
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
  }

  private async offerTo(uid: string) {
    const s = this.stream;
    if (!s) return;
    const g = (this.gen.get(uid) ?? 0) + 1;
    this.gen.set(uid, g);
    const old = this.out.get(uid);
    if (old) {
      old.pc.close();
      this.out.delete(uid);
    }
    const cfg = await this.d.ice();
    if (this.stream !== s || this.gen.get(uid) !== g) return;
    const pc = new RTCPeerConnection(cfg);
    // كل offer ليه sid جديد، عشان الإشارات بتاعة محاولة قديمة متدخلش في الجديدة
    const link: Link = { pc, sid: newId(), queue: [], ready: false };
    this.out.set(uid, link);
    s.getTracks().forEach(t => pc.addTrack(t, s));
    pc.onicecandidate = e => this.d.send({ t: 'rtc', to: uid, d: { type: 'ice', sid: link.sid, c: e.candidate ? e.candidate.toJSON() as never : null } });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') this.tune(pc);
      if (this.out.get(uid) === link) this.d.onOutState?.(uid, pc.connectionState);
    };
    const offer = await pc.createOffer();
    if (this.out.get(uid) !== link) return;
    await pc.setLocalDescription({ type: 'offer', sdp: stereo(offer.sdp || '') });
    if (this.out.get(uid) !== link) return;
    this.d.send({ t: 'rtc', to: uid, d: { type: 'offer', sid: link.sid, sdp: pc.localDescription?.sdp || '' } });
  }

  private tune(pc: RTCPeerConnection) {
    const q = SHARE_QUALITY[this.d.quality()];
    for (const sender of pc.getSenders()) {
      if (!sender.track) continue;
      try {
        const p = sender.getParameters();
        if (!p.encodings?.length) p.encodings = [{}];
        if (sender.track.kind === 'video') {
          p.encodings[0].maxBitrate = q.br;
          p.encodings[0].maxFramerate = q.fps;
          (p as RTCRtpSendParameters & { degradationPreference?: string }).degradationPreference = 'maintain-framerate';
        } else {
          p.encodings[0].maxBitrate = 192_000;
        }
        sender.setParameters(p).catch(() => {});
      } catch {
        /* */
      }
    }
  }

  /* ================= أنا اللي بتفرج ================= */

  watch(sharerUid: string) {
    if (this.watching === sharerUid && this.inLink) return;
    this.unwatch();
    this.watching = sharerUid;
    this.wantTries = 0;
    this.diagLocal.clear();
    this.diagRemote.clear();
    this.askForStream();
  }

  unwatch() {
    if (this.wantTimer) clearTimeout(this.wantTimer);
    this.wantTimer = null;
    if (this.inLink && this.watching) this.d.send({ t: 'rtc', to: this.watching, d: { type: 'bye', sid: this.inLink.sid } });
    this.inLink?.pc.close();
    this.inLink = null;
    this.watching = null;
    this.d.onRemoteStream(null);
  }

  /** ملخص قصير لأسباب الفشل: إيه اللي وصل وإيه اللي اتجرب */
  get diagnosis() {
    const list = (x: Set<string>) => [...x].sort().join('+') || '-';
    return {
      gotOffer: !!this.inLink,
      local: list(this.diagLocal),
      remote: list(this.diagRemote),
      state: this.inLink ? `${this.inLink.pc.connectionState}/${this.inLink.pc.iceConnectionState}` : 'no-offer'
    };
  }

  /** نجرب من الأول بعد ما المحاولات خلصت */
  retry() {
    if (!this.watching) return;
    this.wantTries = 0;
    this.askForStream();
  }

  private askForStream() {
    if (!this.watching) return;
    if (this.wantTimer) clearTimeout(this.wantTimer);
    this.wantTimer = null;
    if (this.wantTries >= MAX_TRIES) {
      this.d.onGiveUp?.();
      return;
    }
    this.wantTries++;
    this.d.send({ t: 'rtc', to: this.watching, d: { type: 'want' } });
    this.arm(Date.now());
  }

  /** لو مفيش صورة وصلت، نطلب تاني. ولو الاتصال لسه بيحاول نديله وقت قبل ما نقطعه */
  private arm(askedAt: number) {
    this.wantTimer = setTimeout(() => {
      this.wantTimer = null;
      const pc = this.inLink?.pc;
      if (pc?.connectionState === 'connected') return;
      const trying = pc && (pc.connectionState === 'connecting' || pc.iceConnectionState === 'checking');
      if (trying && Date.now() - askedAt < CONNECTING_GRACE) return this.arm(askedAt);
      this.askForStream();
    }, ASK_EVERY);
  }

  /* ================= الإشارات ================= */

  async onSignal(from: string, d: RtcSignal) {
    try {
      if (d.type === 'want') {
        if (!this.stream) return;
        this.d.onOutState?.(from, 'asked');
        await this.offerTo(from);
        return;
      }
      if (d.type === 'offer') return await this.onOffer(from, d.sid, d.sdp);
      if (d.type === 'answer') {
        const l = this.out.get(from);
        if (!l || l.sid !== d.sid) return;
        await l.pc.setRemoteDescription({ type: 'answer', sdp: d.sdp });
        l.ready = true;
        for (const c of l.queue.splice(0)) await l.pc.addIceCandidate(c).catch(() => {});
        return;
      }
      if (d.type === 'ice') {
        const l = this.out.get(from)?.sid === d.sid ? this.out.get(from)! : this.inLink?.sid === d.sid ? this.inLink : null;
        if (!d.c) return;
        const c: RTCIceCandidateInit = { candidate: d.c.candidate, sdpMid: d.c.sdpMid ?? undefined, sdpMLineIndex: d.c.sdpMLineIndex ?? undefined };
        if (this.watching === from) this.diagRemote.add(candType(c.candidate) || '?');
        if (!l) {
          const q = this.early.get(d.sid) ?? [];
          if (q.length < 50) q.push(c);
          this.early.set(d.sid, q);
          if (this.early.size > 8) this.early.delete(this.early.keys().next().value as string);
          return;
        }
        if (l.ready) await l.pc.addIceCandidate(c).catch(() => {});
        else l.queue.push(c);
        return;
      }
      if (d.type === 'bye') {
        const l = this.out.get(from);
        if (l && l.sid === d.sid) {
          l.pc.close();
          this.out.delete(from);
        }
        if (this.inLink?.sid === d.sid) {
          this.inLink.pc.close();
          this.inLink = null;
          this.d.onRemoteStream(null);
        }
      }
    } catch (e) {
      console.warn('rtc', e);
    }
  }

  private async onOffer(from: string, sid: string, sdp: string) {
    if (this.watching !== from) return;
    this.inLink?.pc.close();
    const pc = new RTCPeerConnection(await this.d.ice());
    if (this.watching !== from) return pc.close();
    const link: Link = { pc, sid, queue: this.early.get(sid) ?? [], ready: false };
    this.early.delete(sid);
    this.inLink = link;
    pc.ontrack = e => {
      if (this.inLink === link) this.d.onRemoteStream(e.streams[0] || new MediaStream([e.track]));
    };
    pc.onicecandidate = e => {
      if (e.candidate) this.diagLocal.add(candType(e.candidate.candidate) || '?');
      this.d.send({ t: 'rtc', to: from, d: { type: 'ice', sid, c: e.candidate ? e.candidate.toJSON() as never : null } });
    };
    let lostTimer: ReturnType<typeof setTimeout> | null = null;
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      this.d.onState?.(st);
      if (this.inLink !== link) return;
      if (st === 'connected') {
        if (lostTimer) clearTimeout(lostTimer);
        if (this.wantTimer) clearTimeout(this.wantTimer);
        this.wantTimer = null;
        this.wantTries = 0;
      } else if (st === 'failed') {
        this.askForStream();
      } else if (st === 'disconnected') {
        lostTimer = setTimeout(() => {
          if (this.inLink === link && pc.connectionState !== 'connected') this.askForStream();
        }, 4000);
      }
    };
    await pc.setRemoteDescription({ type: 'offer', sdp });
    link.ready = true;
    for (const c of link.queue.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    const ans = await pc.createAnswer();
    await pc.setLocalDescription({ type: 'answer', sdp: stereo(ans.sdp || '') });
    this.d.send({ t: 'rtc', to: from, d: { type: 'answer', sid, sdp: pc.localDescription?.sdp || '' } });
  }

  dispose() {
    this.stopSharing(true);
    this.unwatch();
  }
}
