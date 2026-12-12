/**
 * بروتوكول الرسائل بين الموقع والسيرفر.
 * أي رسالة جاية من برّه بتعدّي على parseClientMessage قبل ما تتنفذ.
 */

export const PROTOCOL_VERSION = 5;

export type Gender = 'm' | 'f';

export const LIMITS = {
  name: 24,
  chat: 2000,
  url: 2048,
  chatHistory: 200,
  sdp: 20000,
  /** أكبر قطعة فيديو بتعدي من السيرفر في الشير الاحتياطي */
  relayFrame: 512 * 1024
} as const;

export const REACTIONS = ['❤️', '😂', '😮', '😭', '🔥', '🐰'] as const;
export type Reaction = (typeof REACTIONS)[number];

export const BROWSER_PRESETS = ['movie', 'fhd', 'sports', 'eco', 'text'] as const;
export type BrowserPreset = (typeof BROWSER_PRESETS)[number];
export const BROWSER_REGIONS = ['auto', 'EU', 'AS', 'NA'] as const;
export type BrowserRegion = (typeof BROWSER_REGIONS)[number];

export interface Member {
  uid: string;
  name: string;
  g: Gender;
  online: boolean;
}

export type MediaSource = { kind: 'yt'; id: string } | { kind: 'url'; url: string };

/** حالة التشغيل. at = وقت السيرفر (ms) اللي كان فيه الفيديو عند ct ثانية */
export interface Playback {
  p: boolean;
  ct: number;
  at: number;
  by: string;
  rev: number;
}

export interface ChatMessage {
  id: string;
  uid: string;
  name: string;
  text: string;
  at: number;
}

export interface BrowserInfo {
  sid: string;
  embedUrl: string;
  adminToken: string | null;
  preset: BrowserPreset;
  region: string;
  openedBy: string;
  at: number;
}

export type Focus = 'browser' | 'media' | 'share' | null;

export type RtcSignal =
  | { type: 'want'; sid?: string }
  | { type: 'offer'; sid: string; sdp: string }
  | { type: 'answer'; sid: string; sdp: string }
  | { type: 'ice'; sid: string; c: RTCIceCandidateLike | null }
  | { type: 'bye'; sid: string }
  /** المتفرج بيطلب الشير يعدي من السيرفر، m = نوع الفيديو اللي يقدر يشغله */
  | { type: 'relay'; sid: string; m: string }
  /** المتفرج بيقول آخر قطعة وصلته (s = رقم الستريم، q = ترتيبها)، عشان اللي بيشيّر يعرف النت شايل قد إيه */
  | { type: 'ack'; sid: string; s: number; q: number };

/** أنواع الفيديو المسموحة في الشير الاحتياطي */
export const RELAY_MIME_RE = /^video\/webm(;codecs=[a-z0-9.,]{1,40})?$/;

export interface RTCIceCandidateLike {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

/* ---------- موقع ← سيرفر ---------- */
export type ClientMessage =
  | { t: 'hello'; uid: string; name: string; g: Gender; v: number }
  | { t: 'time'; c: number }
  | { t: 'chat'; id: string; text: string }
  | { t: 'typing' }
  | { t: 'rx'; e: Reaction }
  | { t: 'media'; src: MediaSource | null }
  | { t: 'pb'; p: boolean; ct: number; at: number; hb: boolean }
  | { t: 'buf'; on: boolean }
  | { t: 'need' }
  | { t: 'share'; on: boolean }
  | { t: 'rtc'; to: string; d: RtcSignal }
  | { t: 'nav'; url: string }
  | { t: 'focus'; f: Exclude<Focus, 'share'> };

/* ---------- سيرفر ← موقع ---------- */
export type ServerMessage =
  | {
      t: 'welcome';
      you: string;
      members: Member[];
      media: MediaSource | null;
      pb: Playback | null;
      chat: ChatMessage[];
      browser: BrowserInfo | null;
      sharer: string | null;
      focus: Focus;
      /** صاحب الأوضة — هو بس اللي يقدر يمسحها */
      owner: string;
      now: number;
    }
  | { t: 'presence'; members: Member[] }
  | { t: 'time'; c: number; s: number }
  | { t: 'chat'; m: ChatMessage }
  | { t: 'typing'; uid: string }
  | { t: 'rx'; uid: string; e: Reaction }
  | { t: 'media'; src: MediaSource | null; by: string; pb: Playback | null }
  | { t: 'pb'; pb: Playback; hb: boolean }
  | { t: 'buf'; uid: string; on: boolean }
  | { t: 'need'; uid: string }
  | { t: 'share'; uid: string; on: boolean }
  | { t: 'rtc'; from: string; d: RtcSignal }
  | { t: 'browser'; info: BrowserInfo | null; by: string | null }
  | { t: 'nav'; uid: string; url: string }
  | { t: 'focus'; f: Focus; by: string }
  | { t: 'deleted'; by: string | null }
  | { t: 'error'; code: string };

/* ---------- تحقق ---------- */
const isStr = (x: unknown, max: number, min = 0): x is string => typeof x === 'string' && x.length >= min && x.length <= max;
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isBool = (x: unknown): x is boolean => typeof x === 'boolean';
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const YT_RE = /^[A-Za-z0-9_-]{11}$/;

const isU32 = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 0xffffffff;

export const isId = (x: unknown): x is string => typeof x === 'string' && ID_RE.test(x);

export function cleanName(x: unknown): string {
  return typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, LIMITS.name) : '';
}

export function isHttpUrl(x: unknown): x is string {
  if (!isStr(x, LIMITS.url, 8)) return false;
  try {
    const u = new URL(x);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function parseMedia(x: unknown): MediaSource | null | undefined {
  if (x === null) return null;
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  if (o.kind === 'yt' && typeof o.id === 'string' && YT_RE.test(o.id)) return { kind: 'yt', id: o.id };
  if (o.kind === 'url' && isHttpUrl(o.url)) return { kind: 'url', url: o.url };
  return undefined;
}

function parseCandidate(x: unknown): RTCIceCandidateLike | null | undefined {
  if (x === null) return null;
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  if (!isStr(o.candidate, 2000)) return undefined;
  return {
    candidate: o.candidate,
    sdpMid: typeof o.sdpMid === 'string' ? o.sdpMid.slice(0, 64) : null,
    sdpMLineIndex: isNum(o.sdpMLineIndex) ? o.sdpMLineIndex : null
  };
}

export function parseSignal(x: unknown): RtcSignal | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const sid = o.sid;
  switch (o.type) {
    case 'want':
      return { type: 'want', ...(isId(sid) ? { sid } : {}) };
    case 'offer':
    case 'answer':
      if (!isId(sid) || !isStr(o.sdp, LIMITS.sdp, 10)) return null;
      return { type: o.type, sid, sdp: o.sdp };
    case 'ice': {
      if (!isId(sid)) return null;
      const c = parseCandidate(o.c);
      return c === undefined ? null : { type: 'ice', sid, c };
    }
    case 'bye':
      return isId(sid) ? { type: 'bye', sid } : null;
    case 'ack':
      return isId(sid) && isU32(o.s) && isU32(o.q) ? { type: 'ack', sid, s: o.s, q: o.q } : null;
    case 'relay':
      return isId(sid) && typeof o.m === 'string' && RELAY_MIME_RE.test(o.m) ? { type: 'relay', sid, m: o.m } : null;
  }
  return null;
}

export function parseClientMessage(raw: unknown): ClientMessage | null {
  let o: Record<string, unknown>;
  try {
    o = typeof raw === 'string' ? JSON.parse(raw) : (raw as Record<string, unknown>);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  switch (o.t) {
    case 'hello': {
      const name = cleanName(o.name);
      if (!isId(o.uid) || !name || (o.g !== 'm' && o.g !== 'f') || !isNum(o.v)) return null;
      return { t: 'hello', uid: o.uid, name, g: o.g, v: o.v };
    }
    case 'time':
      return isNum(o.c) ? { t: 'time', c: o.c } : null;
    case 'chat': {
      if (!isId(o.id) || typeof o.text !== 'string') return null;
      const text = o.text.replace(/\r\n/g, '\n').trim().slice(0, LIMITS.chat);
      return text ? { t: 'chat', id: o.id, text } : null;
    }
    case 'typing':
      return { t: 'typing' };
    case 'rx':
      return (REACTIONS as readonly string[]).includes(o.e as string) ? { t: 'rx', e: o.e as Reaction } : null;
    case 'media': {
      const src = parseMedia(o.src);
      return src === undefined ? null : { t: 'media', src };
    }
    case 'pb':
      if (!isBool(o.p) || !isNum(o.ct) || o.ct < 0 || o.ct > 1e6 || !isNum(o.at)) return null;
      return { t: 'pb', p: o.p, ct: o.ct, at: o.at, hb: o.hb === true };
    case 'buf':
      return isBool(o.on) ? { t: 'buf', on: o.on } : null;
    case 'need':
      return { t: 'need' };
    case 'share':
      return isBool(o.on) ? { t: 'share', on: o.on } : null;
    case 'rtc': {
      const d = parseSignal(o.d);
      return isId(o.to) && d ? { t: 'rtc', to: o.to, d } : null;
    }
    case 'nav':
      return isHttpUrl(o.url) ? { t: 'nav', url: o.url } : null;
    case 'focus':
      return o.f === 'browser' || o.f === 'media' || o.f === null ? { t: 'focus', f: o.f } : null;
  }
  return null;
}

/* ---------- أدوات مشتركة ---------- */
const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/;
export const ROOM_KEY_RE = /^[A-Za-z0-9_-]{22,64}$/;

export function randomString(len: number, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'): string {
  const out: string[] = [];
  const max = 256 - (256 % alphabet.length);
  while (out.length < len) {
    const buf = crypto.getRandomValues(new Uint8Array(len * 2));
    for (const b of buf) {
      if (b < max) out.push(alphabet[b % alphabet.length]);
      if (out.length === len) break;
    }
  }
  return out.join('');
}

export const newRoomCode = () => randomString(8, ROOM_ALPHABET);
export const newRoomKey = () => randomString(32);
export const newId = () => randomString(16);

/** استخراج كود فيديو يوتيوب من أي شكل لينك */
export function youtubeId(input: string): string | null {
  const u = input.trim();
  if (YT_RE.test(u)) return u;
  try {
    const x = new URL(u);
    const host = x.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (host === 'youtu.be') {
      const id = x.pathname.slice(1, 12);
      return YT_RE.test(id) ? id : null;
    }
    if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
    const v = x.searchParams.get('v');
    if (v && YT_RE.test(v.slice(0, 11))) return v.slice(0, 11);
    const m = x.pathname.match(/\/(embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
    return m ? m[2] : null;
  } catch {
    return null;
  }
}

/** مكان الفيديو دلوقتي حسب حالة التشغيل ووقت السيرفر */
export function positionAt(pb: Pick<Playback, 'p' | 'ct' | 'at'>, serverNow: number): number {
  return Math.max(0, pb.ct + (pb.p ? Math.max(0, serverNow - pb.at) / 1000 : 0));
}

/* ---------- الشير الاحتياطي: قطع فيديو بايناري بتعدي من السيرفر ---------- */
// موقع ← سيرفر: [طول الـ uid][uid اللي رايحله][البيانات]
// سيرفر ← موقع: [طول الـ uid][uid اللي باعت][البيانات]

export function packRelay(uid: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + uid.length + data.byteLength);
  out[0] = uid.length;
  for (let i = 0; i < uid.length; i++) out[1 + i] = uid.charCodeAt(i);
  out.set(data, 1 + uid.length);
  return out;
}

export function unpackRelay(buf: ArrayBuffer | Uint8Array): { uid: string; data: Uint8Array } | null {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const n = b[0];
  if (!n || b.byteLength < 2 + n) return null;
  let uid = '';
  for (let i = 0; i < n; i++) uid += String.fromCharCode(b[1 + i]);
  if (!isId(uid)) return null;
  return { uid, data: b.subarray(1 + n) };
}

// جوه البيانات: [نوع 1=بداية 2=تكملة][رقم الستريم 4 بايت][الترتيب 4 بايت]
// البداية فيها كمان [طول النوع][نوع الفيديو]، وبعدهم بايتات الفيديو
export interface RelayChunk {
  start: boolean;
  stream: number;
  seq: number;
  mime?: string;
  bytes: Uint8Array;
}

export function packChunk(c: RelayChunk): Uint8Array {
  const mime = c.start ? (c.mime ?? '') : '';
  const head = 9 + (c.start ? 1 + mime.length : 0);
  const out = new Uint8Array(head + c.bytes.byteLength);
  const v = new DataView(out.buffer);
  out[0] = c.start ? 1 : 2;
  v.setUint32(1, c.stream >>> 0);
  v.setUint32(5, c.seq >>> 0);
  if (c.start) {
    out[9] = mime.length;
    for (let i = 0; i < mime.length; i++) out[10 + i] = mime.charCodeAt(i);
  }
  out.set(c.bytes, head);
  return out;
}

export function unpackChunk(b: Uint8Array): RelayChunk | null {
  if (b.byteLength < 9 || (b[0] !== 1 && b[0] !== 2)) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const start = b[0] === 1;
  const stream = v.getUint32(1);
  const seq = v.getUint32(5);
  if (!start) return { start, stream, seq, bytes: b.subarray(9) };
  const n = b[9];
  if (b.byteLength < 10 + n) return null;
  let mime = '';
  for (let i = 0; i < n; i++) mime += String.fromCharCode(b[10 + i]);
  if (!RELAY_MIME_RE.test(mime)) return null;
  return { start, stream, seq, mime, bytes: b.subarray(10 + n) };
}
