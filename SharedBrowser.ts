import type { BrowserInfo } from '@cinema/shared';

type HbModule = typeof import('@hyperbeam/web');
type HbClient = Awaited<ReturnType<HbModule['default']>>;

let mod: Promise<HbModule> | null = null;
export const loadHyperbeam = () => (mod ??= import('@hyperbeam/web').catch(e => ((mod = null), Promise.reject(e))));

interface Deps {
  volume(): number;
  smooth(): boolean;
  onState(s: 'loading' | 'playing' | 'reconnecting' | 'failed'): void;
  onGone(reason: string): void;
  onCloseWarning(): void;
}

/**
 * المتصفح المشترك (Hyperbeam): Chrome حقيقي على سيرفر، والصورة بتوصل للاتنين بـ WebRTC.
 */
export class SharedBrowser {
  private client: HbClient | null = null;
  private info: BrowserInfo | null = null;
  private token = 0;
  private box: HTMLDivElement | null = null;

  constructor(private host: HTMLElement, private d: Deps) {}

  get sid() {
    return this.info?.sid ?? null;
  }
  get active() {
    return !!this.client;
  }
  get rtt(): number | null {
    try {
      const r = (this.client as unknown as { rtt?: number })?.rtt;
      return typeof r === 'number' && r > 0 ? r : null;
    } catch {
      return null;
    }
  }

  async mount(info: BrowserInfo): Promise<void> {
    if (this.info?.sid === info.sid && (this.client || this.box)) {
      if (info.adminToken && this.info) this.info.adminToken = info.adminToken;
      return;
    }
    this.unmount();
    const my = ++this.token;
    this.info = info;
    this.box = document.createElement('div');
    this.box.className = 'hb-box';
    this.host.appendChild(this.box);
    this.d.onState('loading');
    let m: HbModule;
    try {
      m = await loadHyperbeam();
    } catch {
      if (my === this.token) this.d.onGone('sdk');
      return;
    }
    if (my !== this.token || !this.box) return;
    try {
      const c = await m.default(this.box, info.embedUrl, {
        adminToken: info.adminToken ?? undefined,
        volume: this.d.volume(),
        delegateKeyboard: false,
        playoutDelay: this.d.smooth(),
        timeout: 15000,
        onConnectionStateChange: e => this.d.onState(e.state === 'connecting' ? 'loading' : e.state),
        onDisconnect: e => {
          if (my === this.token) this.d.onGone(e.type);
        },
        onCloseWarning: () => this.d.onCloseWarning()
      });
      if (my !== this.token) {
        c.destroy();
        return;
      }
      this.client = c;
      this.d.onState('playing');
    } catch (e) {
      if (my !== this.token) return;
      const name = (e as Error)?.name || '';
      this.d.onGone(name === 'SessionTerminatedError' ? 'terminated' : name === 'OfflineError' ? 'offline' : 'load');
    }
  }

  unmount() {
    this.token++;
    try {
      this.client?.destroy();
    } catch {
      /* */
    }
    this.client = null;
    this.info = null;
    this.box?.remove();
    this.box = null;
  }

  setVolume(v: number) {
    if (this.client) this.client.volume = v;
  }

  setSmooth(on: boolean) {
    if (this.client) this.client.playoutDelay = on;
  }

  get canNavigate() {
    return !!(this.client && this.info?.adminToken);
  }

  async navigate(url: string): Promise<boolean> {
    if (!this.canNavigate || !this.client) return false;
    try {
      const tabs = await this.client.tabs.query({ active: true });
      const id = tabs?.[0]?.id;
      if (typeof id === 'number') await this.client.tabs.update(id, { url });
      else await this.client.tabs.create({ url, active: true });
      return true;
    } catch {
      return false;
    }
  }
}

/** لو المكتوب لينك نفتحه، لو كلام نبحث عنه */
export function toBrowserUrl(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) return t;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(t)) return 'https://' + t;
  return 'https://www.google.com/search?q=' + encodeURIComponent(t);
}
