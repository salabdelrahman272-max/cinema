import type { Player, PlayerEvents } from './types';

declare global {
  interface Window {
    YT?: any;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let apiPromise: Promise<void> | null = null;
function loadApi(): Promise<void> {
  if (window.YT?.Player) return Promise.resolve();
  if (apiPromise) return apiPromise;
  apiPromise = new Promise<void>((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve();
    };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.async = true;
    s.onerror = () => {
      apiPromise = null;
      reject(new Error('yt'));
    };
    document.head.appendChild(s);
  });
  return apiPromise;
}

const S = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

export class YouTubePlayer implements Player {
  readonly kind = 'yt' as const;
  ready = false;
  private p: any = null;
  private st = -1;
  private intend = false;
  private skipPoll = false;
  private poll: ReturnType<typeof setInterval> | null = null;
  private dead = false;

  constructor(host: HTMLElement, id: string, private ev: PlayerEvents, volume: number) {
    host.textContent = '';
    const inner = document.createElement('div');
    host.appendChild(inner);
    loadApi()
      .then(() => {
        if (this.dead) return;
        this.p = new window.YT.Player(inner, {
          videoId: id,
          width: '100%',
          height: '100%',
          playerVars: { playsinline: 1, rel: 0, fs: 0, modestbranding: 1, iv_load_policy: 3, origin: location.origin },
          events: {
            onReady: () => {
              if (this.dead) return;
              this.ready = true;
              this.setVolume(volume);
              this.startPoll();
              ev.ready();
            },
            onStateChange: (e: { data: number }) => this.onState(e.data),
            onError: (e: { data: number }) =>
              ev.error(e.data === 101 || e.data === 150 ? 'صاحب الفيديو ده مانع تشغيله برّه يوتيوب. افتحوه في المتصفح المشترك.' : 'يوتيوب مش راضي يشغّل الفيديو ده.')
          }
        });
      })
      .catch(() => ev.error('مش قادرين نحمّل يوتيوب. اتأكد من النت.'));
  }

  private onState(s: number) {
    this.st = s;
    if (s === S.PLAYING) {
      const was = this.intend;
      this.intend = true;
      this.ev.bufferEnd();
      if (!was) this.ev.play();
    } else if (s === S.PAUSED) {
      if (this.intend) {
        this.intend = false;
        this.ev.pause();
      }
    } else if (s === S.ENDED) {
      this.intend = false;
    } else if (s === S.BUFFERING) {
      this.ev.bufferStart();
    }
  }

  private startPoll() {
    let last: number | null = null;
    let lastT = 0;
    this.poll = setInterval(() => {
      const now = performance.now();
      const cur = this.time();
      if (last != null && !this.skipPoll) {
        const rate = this.p?.getPlaybackRate?.() ?? 1;
        const expected = last + (this.st === S.PLAYING ? ((now - lastT) / 1000) * rate : 0);
        if (Math.abs(cur - expected) > 1.5) this.ev.seek();
      }
      this.skipPoll = false;
      last = cur;
      lastT = now;
    }, 500);
  }

  time() {
    try {
      return this.p?.getCurrentTime?.() || 0;
    } catch {
      return 0;
    }
  }
  playing() {
    return this.intend;
  }
  buffering() {
    return this.st === S.BUFFERING;
  }
  stuck() {
    return this.st !== S.PLAYING && this.st !== S.BUFFERING;
  }
  play() {
    this.intend = true;
    this.p?.playVideo?.();
  }
  pause() {
    this.intend = false;
    this.p?.pauseVideo?.();
  }
  seek(t: number) {
    this.skipPoll = true;
    this.p?.seekTo?.(Math.max(0, t), true);
  }
  rate() {
    /* يوتيوب مابيدعمش تغيير السرعة بدقة — بنعتمد على seek */
  }
  setVolume(v: number) {
    try {
      this.p?.setVolume?.(Math.round(Math.max(0, Math.min(1, v)) * 100));
      if (v > 0) this.p?.unMute?.();
    } catch {
      /* */
    }
  }
  destroy() {
    this.dead = true;
    if (this.poll) clearInterval(this.poll);
    try {
      this.p?.destroy?.();
    } catch {
      /* */
    }
  }
}
