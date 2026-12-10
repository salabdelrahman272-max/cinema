import { newId, type Gender } from '@cinema/shared';

/* ---------- DOM ---------- */
export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T => {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error('missing element ' + sel);
  return el;
};

export function on<K extends keyof HTMLElementEventMap>(
  el: EventTarget,
  type: K | string,
  fn: (e: HTMLElementEventMap[K]) => void,
  bag?: Disposer
) {
  el.addEventListener(type, fn as EventListener);
  bag?.add(() => el.removeEventListener(type, fn as EventListener));
}

/** بيجمع كل حاجة لازم تتقفل لما الصفحة تتغير */
export class Disposer {
  private fns: (() => void)[] = [];
  add(fn: () => void) {
    this.fns.push(fn);
  }
  interval(fn: () => void, ms: number) {
    const id = setInterval(fn, ms);
    this.add(() => clearInterval(id));
  }
  dispose() {
    for (const f of this.fns.splice(0).reverse()) {
      try {
        f();
      } catch {
        /* */
      }
    }
  }
}

/* ---------- تخزين ---------- */
export const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(k);
      return v == null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* مساحة أو وضع خاص */
    }
  }
};

export interface Prefs {
  uid: string;
  name: string;
  g: Gender;
  volume: number;
  smooth: boolean;
  preset: string;
  region: string;
  shareQ: 'eco' | 'hd' | 'smooth' | 'fhd';
}

const PREFS_KEY = 'cinema.prefs.v2';
export const prefs: Prefs = Object.assign(
  { uid: '', name: '', g: 'm' as Gender, volume: 1, smooth: true, preset: 'movie', region: 'auto', shareQ: 'hd' as const },
  store.get<Partial<Prefs>>(PREFS_KEY, {})
);
if (!/^[A-Za-z0-9_-]{6,64}$/.test(prefs.uid)) prefs.uid = newId();
export const savePrefs = () => store.set(PREFS_KEY, prefs);
savePrefs();

/* ---------- الحساب ---------- */
export interface User {
  id: string;
  email: string;
  name: string;
  g: Gender;
}

export interface RoomItem {
  code: string;
  key: string;
  title: string;
  owner: string;
  ownerName: string | null;
  created: number;
  last: number;
}

export const session: { user: User | null } = { user: null };

/** بنخزن بيانات الحساب في prefs عشان باقي الموقع (الأوضة، الشات) يستخدمها زي ما هو */
export function setUser(u: User | null) {
  session.user = u;
  if (u) {
    prefs.uid = u.id;
    prefs.name = u.name;
    prefs.g = u.g;
    savePrefs();
  }
}

export async function loadUser(): Promise<'ok' | 'out' | 'offline'> {
  const r = await api<{ user?: User }>('/api/me', { timeout: 10000 });
  if (r.ok && r.data.user) {
    setUser(r.data.user);
    return 'ok';
  }
  setUser(null);
  return r.status === 401 ? 'out' : 'offline';
}

/* ---------- رسايل قصيرة ---------- */
export function toast(text: string, ms = 4000) {
  const host = document.getElementById('toast');
  if (!host) return;
  const d = document.createElement('div');
  d.textContent = text;
  host.appendChild(d);
  setTimeout(() => d.remove(), ms);
}

/* ---------- كلام بالمذكر والمؤنث ---------- */
export const gx = (g: Gender | undefined, m: string, f: string) => (g === 'f' ? f : m);

/* ---------- API ---------- */
const API = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, '') || '';
export const apiUrl = (path: string) => API + path;
export const wsUrl = (path: string) => {
  const base = API || location.origin;
  return base.replace(/^http/, 'ws') + path;
};

export async function api<T = unknown>(path: string, init?: { method?: string; body?: unknown; timeout?: number }): Promise<{ ok: boolean; status: number; data: T }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), init?.timeout ?? 20000);
  try {
    const r = await fetch(apiUrl(path), {
      method: init?.method ?? (init?.body ? 'POST' : 'GET'),
      headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
      body: init?.body ? JSON.stringify(init.body) : undefined,
      signal: ctl.signal
    });
    const data = (await r.json().catch(() => ({}))) as T;
    return { ok: r.ok, status: r.status, data };
  } catch {
    return { ok: false, status: 0, data: {} as T };
  } finally {
    clearTimeout(t);
  }
}

/* ---------- الشاشة متطفيش ---------- */
let wake: { released: boolean; release(): Promise<void> } | null = null;
export async function keepAwake() {
  try {
    const nav = navigator as Navigator & { wakeLock?: { request(t: 'screen'): Promise<typeof wake> } };
    if (nav.wakeLock && (!wake || wake.released)) wake = await nav.wakeLock.request('screen');
  } catch {
    /* مش مدعوم */
  }
}

export const hhmm = (ts: number) => {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
};
