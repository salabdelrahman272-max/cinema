import type { Player, PlayerEvents } from './types';

/** مشغل للينكات المباشرة: mp4 / webm / m3u8 */
export class HtmlPlayer implements Player {
  readonly kind = 'html' as const;
  ready = false;
  private v: HTMLVideoElement;
  private hls: { destroy(): void } | null = null;
  private progSeek = 0;
  private off: (() => void)[] = [];
  private dead = false;

  constructor(host: HTMLElement, url: string, private ev: PlayerEvents, volume: number) {
    host.textContent = '';
    const v = document.createElement('video');
    v.playsInline = true;
    v.controls = true;
    v.preload = 'auto';
    v.setAttribute('controlslist', 'nofullscreen nodownload noremoteplayback');
    v.disablePictureInPicture = true;
    v.volume = Math.max(0, Math.min(1, volume));
    host.appendChild(v);
    this.v = v;

    const on = (t: string, f: () => void) => {
      v.addEventListener(t, f);
      this.off.push(() => v.removeEventListener(t, f));
    };
    on('loadedmetadata', () => {
      if (!this.ready) {
        this.ready = true;
        ev.ready();
      }
    });
    on('play', () => ev.play());
    on('pause', () => {
      if (!v.seeking && !v.ended) ev.pause();
    });
    on('seeked', () => {
      const p = this.progSeek;
      this.progSeek = 0;
      if (p && performance.now() - p < 3000) return;
      ev.seek();
    });
    on('waiting', () => ev.bufferStart());
    on('playing', () => ev.bufferEnd());
    on('error', () => {
      if (v.error) ev.error('اللينك ده مش فيديو مباشر يتشغل. جرّب تفتحه في المتصفح المشترك.');
    });

    if (/\.m3u8(\?|#|$)/i.test(url) && !v.canPlayType('application/vnd.apple.mpegurl')) {
      import('hls.js')
        .then(({ default: Hls }) => {
          if (this.dead) return;
          if (!Hls.isSupported()) return ev.error('المتصفح ده مش بيدعم البث ده.');
          const h = new Hls({ enableWorker: true, maxBufferLength: 60, backBufferLength: 30 });
          h.on(Hls.Events.ERROR, (_e, d) => {
            if (d.fatal) ev.error('البث وقف. اتأكد من اللينك.');
          });
          h.loadSource(url);
          h.attachMedia(v);
          this.hls = h;
        })
        .catch(() => ev.error('مش قادرين نحمّل مشغّل البث.'));
    } else {
      v.src = url;
    }
  }

  time() {
    return this.v.currentTime || 0;
  }
  playing() {
    return !this.v.paused && !this.v.ended;
  }
  buffering() {
    return !this.v.paused && this.v.readyState < 3;
  }
  stuck() {
    return this.v.paused;
  }
  play() {
    const p = this.v.play();
    if (p) p.catch(() => this.ev.blocked());
  }
  pause() {
    this.v.pause();
  }
  seek(t: number) {
    this.progSeek = performance.now();
    this.v.currentTime = Math.max(0, t);
  }
  rate(r: number) {
    this.v.playbackRate = r;
  }
  setVolume(v: number) {
    this.v.volume = Math.max(0, Math.min(1, v));
    this.v.muted = v === 0;
  }
  destroy() {
    this.dead = true;
    this.off.forEach(f => f());
    try {
      this.hls?.destroy();
    } catch {
      /* */
    }
    this.v.removeAttribute('src');
    this.v.load();
    this.v.remove();
  }
}
