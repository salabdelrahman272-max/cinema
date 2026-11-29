export interface PlayerEvents {
  ready(): void;
  play(): void;
  pause(): void;
  seek(): void;
  bufferStart(): void;
  bufferEnd(): void;
  blocked(): void;
  error(msg: string): void;
}

/** واجهة موحدة لأي مشغل (يوتيوب أو فيديو عادي) عشان محرك المزامنة مايفرقش */
export interface Player {
  readonly kind: 'yt' | 'html';
  readonly ready: boolean;
  time(): number;
  playing(): boolean;
  buffering(): boolean;
  /** المفروض شغال بس فعلياً واقف (المتصفح منع التشغيل التلقائي) */
  stuck(): boolean;
  play(): void;
  pause(): void;
  seek(t: number): void;
  rate(r: number): void;
  setVolume(v: number): void;
  destroy(): void;
}
