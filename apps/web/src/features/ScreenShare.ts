import { newId, unpackChunk, unpackRelay, type ClientMessage, type RtcSignal } from '@cinema/shared';
import { RelayReceiver, RelaySender, playableMime } from './ShareRelay';
import { buildLadder, fit, step, type LadderState, type Tier } from './shareLadder';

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
  /** الشير الاحتياطي من السيرفر */
  sendBinary(b: Uint8Array): boolean;
  buffered(): number;
  video(): HTMLVideoElement;
  onRelaySrc(url: string | null): void;
  /** الصورة الاحتياطية اتجمع منها كفاية: نبدأ التشغيل */
  onRelayPlay(): void;
  /** للتجربة: نروح للطريق الاحتياطي على طول */
  forceRelay?(): boolean;
}

/** نوع مرشح ICE: host / srflx / relay */
const candType = (c: string | undefined) => /\btyp (\w+)/.exec(c || '')?.[1] || '';

/** كام مرة نطلب الشير قبل ما نستسلم، وقد إيه نستنى الاتصال وهو بيحاول */
const MAX_TRIES = 6;
const ASK_EVERY = 7000;
const CONNECTING_GRACE = 20000;
/** لو الاتصال المباشر ماوصلش في المدة دي من أول offer، نعدّي الشير من السيرفر */
const RELAY_AFTER = 12000;
/** لو الطريق الاحتياطي مابدأش في المدة دي نطلبه تاني */
const RELAY_WAIT = 10000;
const RELAY_TRIES = 3;
/** أعلى جودة للشير الاحتياطي عشان النت يلاحق */
const RELAY_MAX_BR = 2_200_000;

interface Link {
  pc: RTCPeerConnection;
  sid: string;
  queue: RTCIceCandidateInit[];
  ready: boolean;
  stats?: ReturnType<typeof setInterval>;
  ladder?: Tier[];
  lad?: LadderState;
}

/** صوت ستيريو بجودة عالية بدل صوت المكالمات العادي */
const stereo = (sdp: string) =>
  sdp.replace(/a=fmtp:(\d+) ([^\r\n]*useinbandfec=1[^\r\n]*)/g, (m, pt, rest) =>
    rest.includes('stereo=1') ? m : `a=fmtp:${pt} ${rest};stereo=1;sprop-stereo=1;maxaveragebitrate=192000`
  );

/** نخلي الصورة تبدأ بسرعة معقولة بدل ما تبدأ واطية وتطلع بالراحة (Chrome بس) */
export const startRate = (sdp: string, kbps: number) =>
  sdp.replace(/a=rtpmap:(\d+) (VP9|VP8|H264|AV1)\/90000/g, (m, pt) => {
    const re = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
    return re.test(sdp) ? m : `${m}\r\na=fmtp:${pt} x-google-start-bitrate=${kbps}`;
  }).replace(/a=fmtp:(\d+) ([^\r\n]*)/g, (m, pt, rest) => {
    if (rest.includes('x-google-start-bitrate') || /apt=|minptime|useinbandfec/.test(rest)) return m;
    return new RegExp(`a=rtpmap:${pt} (VP9|VP8|H264|AV1)/90000`).test(sdp) ? `${m};x-google-start-bitrate=${kbps}` : m;
  });

/** VP9 الأول: نفس السرعة بتدي صورة أنضف من VP8 بكتير. لو الطرف التاني مش بيدعمه بيرجع لـ VP8 لوحده */
function preferCodecs(pc: RTCPeerConnection) {
  const caps = RTCRtpSender.getCapabilities?.('video')?.codecs;
  if (!caps) return;
  const rank = (c: { mimeType: string; sdpFmtpLine?: string }) => {
    const m = c.mimeType.toLowerCase();
    if (m === 'video/vp9') return /profile-id=(1|2|3)/.test(c.sdpFmtpLine || '') ? 5 : 0;
    if (m === 'video/vp8') return 1;
    if (m === 'video/h264') return 2;
    if (m === 'video/av1') return 3;
    return 4; // rtx / red / ulpfec
  };
  const sorted = [...caps].sort((a, b) => rank(a) - rank(b));
  for (const t of pc.getTransceivers()) {
    if (t.sender.track?.kind !== 'video' || !t.setCodecPreferences) continue;
    try {
      t.setCodecPreferences(sorted);
    } catch {
      /* */
    }
  }
}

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
  /** الشير الاحتياطي: اللي ببعتلهم، واللي بستقبل منه */
  private relayOut = new Map<string, RelaySender>();
  private relayIn: { sid: string; rx: RelayReceiver } | null = null;
  private relayTimer: ReturnType<typeof setTimeout> | null = null;
  private relayTries = 0;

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
    for (const r of this.relayOut.values()) r.stop();
    this.relayOut.clear();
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
    preferCodecs(pc);
    this.tune(pc);
    // نبدأ بمستوى يناسب سرعة البداية، ونطلع لو الخط شايل
    const q = SHARE_QUALITY[this.d.quality()];
    link.ladder = buildLadder({ h: q.h, fps: q.fps });
    link.lad = { i: fit(link.ladder, 1500), down: 0, up: 0, lastDown: -1e9 };
    this.applyTier(link);
    pc.onicecandidate = e => this.d.send({ t: 'rtc', to: uid, d: { type: 'ice', sid: link.sid, c: e.candidate ? e.candidate.toJSON() as never : null } });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        this.tune(pc);
        this.applyTier(link);
      }
      if (this.out.get(uid) === link) this.d.onOutState?.(uid, pc.connectionState);
      if (pc.connectionState === 'connected') this.watchStats(uid, link);
    };
    const offer = await pc.createOffer();
    if (this.out.get(uid) !== link) return;
    await pc.setLocalDescription({ type: 'offer', sdp: stereo(offer.sdp || '') });
    if (this.out.get(uid) !== link) return;
    this.d.send({ t: 'rtc', to: uid, d: { type: 'offer', sid: link.sid, sdp: pc.localDescription?.sdp || '' } });
  }

  /** كل 2 ثانية: الجودة اللي واصلة فعلاً، وإيه اللي مقللها */
  private watchStats(uid: string, link: Link) {
    if (link.stats) return;
    let last = 0;
    let lastAt = 0;
    let lastLost = 0;
    let lastGot = 0;
    link.stats = setInterval(async () => {
      if (this.out.get(uid) !== link || link.pc.connectionState === 'closed') {
        clearInterval(link.stats);
        return;
      }
      if (link.pc.connectionState !== 'connected') return;
      try {
        const r = await link.pc.getStats();
        let h = 0;
        let fps = 0;
        let bytes = 0;
        let limit = '';
        let pair = '';
        let remote = '';
        let lost = 0;
        let got = 0;
        let frac = 0;
        const cands = new Map<string, { t: string; proto: string }>();
        r.forEach(v => {
          if (v.type === 'outbound-rtp' && v.kind === 'video') {
            h = Math.max(h, v.frameHeight || 0);
            fps = Math.max(fps, Math.round(v.framesPerSecond || 0));
            bytes += v.bytesSent || 0;
            if (v.qualityLimitationReason && v.qualityLimitationReason !== 'none') limit = v.qualityLimitationReason;
          }
          if (v.type === 'transport' && v.selectedCandidatePairId) pair = v.selectedCandidatePairId;
          if (v.type === 'remote-candidate' || v.type === 'local-candidate')
            cands.set(v.id, { t: v.candidateType, proto: v.relayProtocol || v.protocol || '' });
          if (v.type === 'remote-inbound-rtp' && v.kind === 'video') {
            lost = v.packetsLost || 0;
            got = (v.packetsReceived as number | undefined) ?? 0;
            frac = v.fractionLost || 0;
          }
        });
        const p = pair
          ? (r.get(pair) as { remoteCandidateId?: string; localCandidateId?: string; availableOutgoingBitrate?: number } | undefined)
          : undefined;
        let proto = '';
        if (p) {
          const lc = cands.get(p.localCandidateId || '');
          const rc = cands.get(p.remoteCandidateId || '');
          remote = lc?.t === 'relay' || rc?.t === 'relay' ? 'turn' : 'p2p';
          proto = lc?.proto || '';
        }
        const now = performance.now();
        const kbps = lastAt ? Math.round(((bytes - last) * 8) / (now - lastAt)) : 0;
        // الفقد في آخر 2 ثانية بس
        const dl = lost - lastLost;
        const dg = got - lastGot;
        const loss = got && dg + dl > 0 ? Math.max(0, dl) / (dg + dl) : frac;
        last = bytes;
        lastAt = now;
        lastLost = lost;
        lastGot = got;
        if (!h || !kbps) return;
        const avail = Math.round((p?.availableOutgoingBitrate || 0) / 1000);
        if (link.ladder && link.lad && avail) {
          const before = link.lad.i;
          link.lad = step(link.ladder, link.lad, avail, loss, Date.now());
          if (link.lad.i !== before) this.applyTier(link);
        }
        this.d.onOutState?.(uid, `ok:${h}|${fps}|${kbps}|${limit}|${remote}|${avail}|${Math.round(loss * 100)}|${proto}`);
      } catch {
        /* */
      }
    }, 2000);
  }

  /** نطبق مستوى السلم: نصغّر الصورة ونقلل الفريمات من عند المصدر، فالجودة تفضل ثابتة بدل ما تتهز */
  private applyTier(link: Link) {
    const t = link.ladder?.[link.lad?.i ?? 0];
    if (!t) return;
    for (const sender of link.pc.getSenders()) {
      if (sender.track?.kind !== 'video') continue;
      try {
        const p = sender.getParameters();
        if (!p.encodings?.length) continue;
        const srcH = sender.track.getSettings().height || t.h;
        p.encodings[0].scaleResolutionDownBy = Math.max(1, srcH / t.h);
        p.encodings[0].maxFramerate = t.fps;
        sender.setParameters(p).catch(() => {});
      } catch {
        /* */
      }
    }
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
          (p.encodings[0] as RTCRtpEncodingParameters & { networkPriority?: string }).networkPriority = 'high';
          // 'balanced': لما النت يضيق ننزل شوية في الاتنين، بدل ما الصورة كلها تبقى مشوشة عشان السلاسة
          (p as RTCRtpSendParameters & { degradationPreference?: string }).degradationPreference =
            this.d.quality() === 'smooth' ? 'maintain-framerate' : 'balanced';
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
    if (this.watching === sharerUid && (this.inLink || this.relayIn)) return;
    this.unwatch();
    this.watching = sharerUid;
    this.wantTries = 0;
    this.diagLocal.clear();
    this.diagRemote.clear();
    this.relayTries = 0;
    if (this.d.forceRelay?.() && playableMime()) this.useRelay();
    else this.askForStream();
  }

  unwatch() {
    if (this.wantTimer) clearTimeout(this.wantTimer);
    this.wantTimer = null;
    if (this.inLink && this.watching) this.d.send({ t: 'rtc', to: this.watching, d: { type: 'bye', sid: this.inLink.sid } });
    this.inLink?.pc.close();
    this.inLink = null;
    this.stopRelayIn(true);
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
      state: this.relayIn
        ? `relay/${this.relayIn.rx.isLive ? 'live' : 'wait'}`
        : this.inLink
          ? `${this.inLink.pc.connectionState}/${this.inLink.pc.iceConnectionState}`
          : 'no-offer',
      relay: !!this.relayIn
    };
  }

  /** نجرب من الأول بعد ما المحاولات خلصت */
  retry() {
    if (!this.watching) return;
    this.wantTries = 0;
    this.relayTries = 0;
    this.stopRelayIn(true);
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
      // الطرف التاني رد بس الاتصال المباشر مش بيفتح: نعدّي من السيرفر
      if (pc && playableMime()) return this.useRelay();
      this.askForStream();
    }, ASK_EVERY);
  }

  /* ================= الإشارات ================= */

  async onSignal(from: string, d: RtcSignal) {
    try {
      if (d.type === 'want') {
        if (!this.stream) return;
        this.relayOut.get(from)?.stop();
        this.relayOut.delete(from);
        this.d.onOutState?.(from, 'asked');
        await this.offerTo(from);
        return;
      }
      if (d.type === 'relay') return this.startRelayTo(from, d.sid, d.m);
      if (d.type === 'ack') {
        const r = this.relayOut.get(from);
        if (r && r.sid === d.sid) r.ack(d.s, d.q);
        return;
      }
      if (d.type === 'offer') return await this.onOffer(from, d.sid, d.sdp);
      if (d.type === 'answer') {
        const l = this.out.get(from);
        if (!l || l.sid !== d.sid) return;
        await l.pc.setRemoteDescription({ type: 'answer', sdp: startRate(d.sdp, 1500) });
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
        const r = this.relayOut.get(from);
        if (r && r.sid === d.sid) {
          r.stop();
          this.relayOut.delete(from);
        }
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
    if (this.watching !== from || this.relayIn) return;
    this.inLink?.pc.close();
    const pc = new RTCPeerConnection(await this.d.ice());
    if (this.watching !== from) return pc.close();
    const link: Link = { pc, sid, queue: this.early.get(sid) ?? [], ready: false };
    this.early.delete(sid);
    this.inLink = link;
    if (this.relayTimer) clearTimeout(this.relayTimer);
    this.relayTimer = setTimeout(() => {
      this.relayTimer = null;
      if (this.inLink === link && pc.connectionState !== 'connected' && playableMime()) this.useRelay();
    }, RELAY_AFTER);
    pc.ontrack = e => {
      // مخزن صغير عند المتفرج يمتص تقطيع النت (Chrome)
      try {
        (e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number }).jitterBufferTarget = 800;
      } catch {
        /* */
      }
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
        if (this.relayTimer) clearTimeout(this.relayTimer);
        this.relayTimer = null;
        if (this.wantTimer) clearTimeout(this.wantTimer);
        this.wantTimer = null;
        this.wantTries = 0;
      } else if (st === 'failed') {
        if (playableMime()) this.useRelay();
        else this.askForStream();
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

  /* ================= الشير الاحتياطي ================= */

  /** عند اللي بيشيّر: متفرج طلب الصورة تعدي من السيرفر */
  private startRelayTo(uid: string, sid: string, mime: string) {
    const s = this.stream;
    if (!s) return;
    // الاتصال المباشر معاه مش شغال، نقفله
    const l = this.out.get(uid);
    if (l) {
      l.pc.close();
      this.out.delete(uid);
    }
    this.relayOut.get(uid)?.stop();
    const br = Math.min(SHARE_QUALITY[this.d.quality()].br, RELAY_MAX_BR);
    const r = RelaySender.create(uid, sid, mime, s, br, this.d, label => {
      if (this.relayOut.get(uid) === r) this.d.onOutState?.(uid, `relay:${label}`);
    });
    if (!r) {
      this.relayOut.delete(uid);
      return;
    }
    this.relayOut.set(uid, r);
    this.d.onOutState?.(uid, 'relay-asked');
  }

  /** نوقف الإرسال للناس اللي خرجت */
  keepOnly(online: Set<string>) {
    for (const [uid, r] of this.relayOut) {
      if (online.has(uid)) continue;
      r.stop();
      this.relayOut.delete(uid);
    }
  }

  /** عند المتفرج: نطلب الصورة تعدي من السيرفر */
  private useRelay() {
    const from = this.watching;
    const mime = playableMime();
    if (!from || !mime) return;
    if (this.wantTimer) clearTimeout(this.wantTimer);
    this.wantTimer = null;
    if (this.relayTimer) clearTimeout(this.relayTimer);
    this.relayTimer = null;
    if (this.inLink) {
      this.d.send({ t: 'rtc', to: from, d: { type: 'bye', sid: this.inLink.sid } });
      this.inLink.pc.close();
      this.inLink = null;
      this.d.onRemoteStream(null);
    }
    this.stopRelayIn(false);
    if (this.relayTries >= RELAY_TRIES) {
      this.d.onRelaySrc(null);
      this.d.onGiveUp?.();
      return;
    }
    this.relayTries++;
    const sid = newId();
    const rx = new RelayReceiver(
      () => this.d.video(),
      url => {
        if (this.relayIn?.rx === rx) this.d.onRelaySrc(url);
      },
      () => {
        if (this.relayIn?.rx === rx) this.useRelay();
      },
      () => {
        if (this.relayIn?.rx !== rx) return;
        this.relayTries = 0;
        this.d.onState?.('connected');
        this.d.onRelayPlay();
      },
      (s, q) => {
        if (this.relayIn?.rx === rx) this.d.send({ t: 'rtc', to: from, d: { type: 'ack', sid, s, q } });
      }
    );
    this.relayIn = { sid, rx };
    this.d.onState?.('relay-wait');
    this.d.send({ t: 'rtc', to: from, d: { type: 'relay', sid, m: mime } });
    this.relayTimer = setTimeout(() => {
      this.relayTimer = null;
      if (this.relayIn?.rx === rx && !rx.isLive) this.useRelay();
    }, RELAY_WAIT);
  }

  private stopRelayIn(clearVideo: boolean) {
    if (this.relayTimer) clearTimeout(this.relayTimer);
    this.relayTimer = null;
    const r = this.relayIn;
    if (!r) return;
    this.relayIn = null;
    if (this.watching) this.d.send({ t: 'rtc', to: this.watching, d: { type: 'bye', sid: r.sid } });
    r.rx.dispose();
    if (clearVideo) this.d.onRelaySrc(null);
  }

  /** قطعة فيديو جاية من السيرفر */
  onBinary(buf: ArrayBuffer) {
    const r = unpackRelay(buf);
    if (!r || r.uid !== this.watching || !this.relayIn) return;
    const c = unpackChunk(r.data);
    if (c) this.relayIn.rx.push(c);
  }

  dispose() {
    this.stopSharing(true);
    this.unwatch();
  }
}
