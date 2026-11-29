import { positionAt, type ClientMessage, type Playback } from '@cinema/shared';
import type { Player } from '../players/types';

export interface SyncDeps {
  myUid: string;
  send(m: ClientMessage): void;
  serverNow(): number;
  /** وقت محلي ثابت (performance.now) */
  mono?: () => number;
  onWaiting(text: string | null): void;
  onBlocked(): void;
}

const SUPPRESS_MS = 900;
const BUF_SUPPRESS_MS = 3500;
const BUF_DELAY_MS = 900;
const HEARTBEAT_MS = 2500;

/**
 * محرك المزامنة:
 * - أي حد يشغّل/يوقف/يقدّم بيبقى "القائد" وبيبعت حالته كل 2.5 ثانية
 * - التاني بيظبط نفسه: قفزة لو الفرق كبير، أو تسريع/تبطيء خفيف (±8%) لو صغير، عشان مايبانش
 * - لو حد النت عنده وقف يحمّل، التاني بيستناه
 */
export class SyncEngine {
  private player: Player | null = null;
  private pending: Playback | null = null;
  private suppressUntil = 0;
  private bufSuppressUntil = 0;
  private bufTimer: ReturnType<typeof setTimeout> | null = null;
  private rateTimer: ReturnType<typeof setTimeout> | null = null;
  private hbTimer: ReturnType<typeof setInterval>;
  private bufSent = false;
  private pausedForBuf = false;
  private lastRev = -1;
  leader: 'me' | 'them' | null = null;
  partnerName = '';

  constructor(private d: SyncDeps) {
    this.hbTimer = setInterval(() => this.heartbeat(), HEARTBEAT_MS);
  }

  private mono() {
    return this.d.mono ? this.d.mono() : performance.now();
  }

  attach(p: Player, snapshot: Playback | null) {
    this.detach();
    this.player = p;
    this.pending = snapshot;
    this.leader = snapshot ? (snapshot.by === this.d.myUid ? 'me' : 'them') : 'me';
    this.lastRev = -1;
  }

  detach() {
    this.player = null;
    this.pending = null;
    this.pausedForBuf = false;
    this.bufSent = false;
    if (this.bufTimer) clearTimeout(this.bufTimer);
    if (this.rateTimer) clearTimeout(this.rateTimer);
    this.d.onWaiting(null);
  }

  dispose() {
    this.detach();
    clearInterval(this.hbTimer);
  }

  /* ---------- أحداث المشغل المحلي ---------- */

  onReady() {
    const p = this.player;
    if (!p) return;
    if (this.pending) {
      const s = this.pending;
      this.pending = null;
      this.apply(s, false);
    } else {
      this.d.send({ t: 'need' });
    }
  }

  onLocal(_kind: 'play' | 'pause' | 'seek') {
    if (!this.player?.ready) return;
    if (this.mono() < this.suppressUntil) return;
    this.leader = 'me';
    this.pausedForBuf = false;
    this.d.onWaiting(null);
    this.broadcast(false);
  }

  onBufferStart() {
    if (this.mono() < this.bufSuppressUntil) return;
    if (this.bufTimer) clearTimeout(this.bufTimer);
    this.bufTimer = setTimeout(() => {
      const p = this.player;
      if (p?.ready && p.playing() && p.buffering()) {
        this.bufSent = true;
        this.d.send({ t: 'buf', on: true });
      }
    }, BUF_DELAY_MS);
  }

  onBufferEnd() {
    if (this.bufTimer) clearTimeout(this.bufTimer);
    if (this.bufSent) {
      this.bufSent = false;
      this.d.send({ t: 'buf', on: false });
      this.leader = 'me';
      this.broadcast(false);
    }
  }

  /* ---------- رسايل من السيرفر ---------- */

  onRemotePlayback(pb: Playback, hb: boolean) {
    if (pb.by === this.d.myUid) return;
    if (pb.rev <= this.lastRev && hb) return;
    this.lastRev = Math.max(this.lastRev, pb.rev);
    this.apply(pb, hb);
  }

  onRemoteBuffer(on: boolean) {
    const p = this.player;
    if (!p?.ready) return;
    if (on) {
      if (p.playing()) {
        this.programmatic(() => p.pause());
        this.pausedForBuf = true;
        this.d.onWaiting(`${this.partnerName || 'التاني'} بيحمّل… ثانية`);
      }
    } else {
      this.d.onWaiting(null);
    }
  }

  onNeed() {
    if (this.player?.ready) this.broadcast(false);
  }

  /** لما المستخدم يدوس "اضغط عشان يشتغل" بعد ما المتصفح منع التشغيل */
  resume() {
    const p = this.player;
    if (!p?.ready) return;
    p.play();
    this.d.send({ t: 'need' });
  }

  /* ---------- الداخلي ---------- */

  private programmatic(fn: () => void) {
    const n = this.mono();
    this.suppressUntil = n + SUPPRESS_MS;
    this.bufSuppressUntil = n + BUF_SUPPRESS_MS;
    fn();
  }

  private broadcast(hb: boolean) {
    const p = this.player;
    if (!p?.ready) return;
    this.d.send({ t: 'pb', p: p.playing(), ct: p.time(), at: this.d.serverNow(), hb });
  }

  private heartbeat() {
    const p = this.player;
    if (this.leader === 'me' && p?.ready && p.playing() && !p.buffering() && !this.pausedForBuf) this.broadcast(true);
  }

  private apply(pb: Playback, hb: boolean) {
    const p = this.player;
    if (!p) return;
    if (!p.ready) {
      this.pending = pb;
      return;
    }
    if (hb && (this.pausedForBuf || p.buffering())) return;
    if (!hb) {
      this.leader = pb.by === this.d.myUid ? 'me' : 'them';
      this.pausedForBuf = false;
      this.d.onWaiting(null);
    }
    const target = positionAt(pb, this.d.serverNow());
    const diff = target - p.time();
    const yt = p.kind === 'yt';
    const lead = yt ? 0.35 : 0.12;

    if (!pb.p) {
      if (p.playing()) this.programmatic(() => p.pause());
      if (Math.abs(diff) > 0.3) this.programmatic(() => p.seek(target));
      p.rate(1);
      return;
    }
    if (!p.playing()) {
      this.programmatic(() => {
        if (Math.abs(diff) > 0.3) p.seek(target + lead);
        p.play();
      });
      setTimeout(() => {
        if (this.player === p && p.playing() && p.stuck()) this.d.onBlocked();
      }, 1800);
      return;
    }
    const big = (yt ? 0.9 : 0.5) * (hb ? 1.6 : 1);
    if (Math.abs(diff) > big) {
      p.rate(1);
      this.programmatic(() => p.seek(target + lead));
      return;
    }
    if (!yt && Math.abs(diff) > 0.06) {
      const r = 1 + Math.max(-0.08, Math.min(0.08, diff * 0.5));
      p.rate(r);
      if (this.rateTimer) clearTimeout(this.rateTimer);
      const ms = Math.min(4000, (Math.abs(diff) / Math.abs(r - 1)) * 1000);
      this.rateTimer = setTimeout(() => this.player === p && p.rate(1), ms);
    }
  }
}
