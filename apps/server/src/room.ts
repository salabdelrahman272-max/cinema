import { DurableObject } from 'cloudflare:workers';
import {
  BROWSER_PRESETS,
  LIMITS,
  PROTOCOL_VERSION,
  parseClientMessage,
  type BrowserInfo,
  type BrowserPreset,
  type ChatMessage,
  type ClientMessage,
  type Focus,
  type Gender,
  type MediaSource,
  type Member,
  type Playback,
  type ServerMessage
} from '@cinema/shared';
import type { Env } from './env';
import { hbAlive, hbCreate, hbEnd } from './hyperbeam';
import { safeEqual } from './util';

interface Attachment {
  uid: string;
  name: string;
  g: Gender;
}

interface Meta {
  code: string;
  key: string;
  createdAt: number;
}

type StoredMember = { name: string; g: Gender; seen: number };

const MAX_MEMBERS = 12;
/** الأوضة اللي محدش دخلها المدة دي بتتمسح لوحدها بكل اللي فيها */
const IDLE_DELETE_MS = 30 * 24 * 60 * 60_000;
const BROWSER_CHECK_MS = 6 * 60_000;

/**
 * أوضة واحدة = Durable Object واحد.
 * كل الرسايل بتعدي من هنا، فمفيش اعتماد على اتصال مباشر بين الأجهزة.
 * الحالة (الشات، اللي شغال، المتصفح) متخزنة، فأي حد يدخل أو يرجع بياخدها فوراً.
 */
export class Room extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta | null = null;
  private members = new Map<string, StoredMember>();
  private media: MediaSource | null = null;
  private pb: Playback | null = null;
  private browser: BrowserInfo | null = null;
  private sharer: string | null = null;
  private focus: Focus = null;
  private rev = 0;
  private lastPbSave = 0;
  private chatInserts = 0;
  private opening: Promise<{ ok: true; info: BrowserInfo } | { ok: false; error: string; status?: number }> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // ping/pong من غير ما الأوضة تصحى — بيخلي الاتصال حي ومن غير تكلفة
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(
        'CREATE TABLE IF NOT EXISTS chat (id TEXT PRIMARY KEY, uid TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)'
      );
      this.sql.exec('CREATE INDEX IF NOT EXISTS chat_at ON chat(at)');
      const m = await ctx.storage.get(['meta', 'members', 'media', 'pb', 'browser', 'sharer', 'focus']);
      this.meta = (m.get('meta') as Meta) ?? null;
      this.members = new Map(Object.entries((m.get('members') as Record<string, StoredMember>) ?? {}));
      this.media = (m.get('media') as MediaSource) ?? null;
      this.pb = (m.get('pb') as Playback) ?? null;
      this.browser = (m.get('browser') as BrowserInfo) ?? null;
      this.sharer = (m.get('sharer') as string) ?? null;
      this.focus = (m.get('focus') as Focus) ?? null;
      this.rev = this.pb?.rev ?? 0;
    });
  }

  /* ================= RPC من الـ Worker ================= */

  async init(code: string, key: string): Promise<boolean> {
    if (this.meta) return false;
    this.meta = { code, key, createdAt: Date.now() };
    await this.ctx.storage.put('meta', this.meta);
    return true;
  }

  /** مسح نهائي: الشات والحالة والمفتاح، وكل اللي جوه بيطلعوا */
  async destroy(key: string, uid: string): Promise<boolean> {
    if (!(await this.verify(key))) return false;
    await this.wipe(uid);
    return true;
  }

  private async wipe(by: string | null) {
    if (this.browser) await hbEnd(this.env, this.browser.sid);
    const data = JSON.stringify({ t: 'deleted', by } satisfies ServerMessage);
    for (const s of this.ctx.getWebSockets()) {
      try {
        s.send(data);
        s.close(4004, 'deleted');
      } catch {
        /* */
      }
    }
    await this.ctx.storage.deleteAlarm();
    try {
      this.sql.exec('DROP TABLE IF EXISTS chat');
    } catch {
      /* */
    }
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.members = new Map();
    this.media = null;
    this.pb = null;
    this.browser = null;
    this.sharer = null;
    this.focus = null;
  }

  async verify(key: string): Promise<boolean> {
    return !!this.meta && safeEqual(key, this.meta.key);
  }

  async openBrowser(key: string, uid: string, preset: string, region: string) {
    if (!(await this.verify(key))) return { ok: false as const, error: 'key' };
    if (!this.env.HB_API_KEY) return { ok: false as const, error: 'no_hb' };
    const p: BrowserPreset = (BROWSER_PRESETS as readonly string[]).includes(preset) ? (preset as BrowserPreset) : 'movie';

    if (this.browser) {
      const alive = await hbAlive(this.env, this.browser.sid);
      if (alive !== false && this.browser) {
        await this.setFocus('browser', uid, true);
        return { ok: true as const, info: this.browser };
      }
      await this.clearBrowser(null);
    }

    if (!this.opening) {
      this.opening = (async () => {
        const r = await hbCreate(this.env, 'cinema-' + this.meta!.code, p, region);
        if (!r.ok) return { ok: false as const, error: 'hyperbeam', status: r.status };
        const info: BrowserInfo = {
          sid: r.sid,
          embedUrl: r.embedUrl,
          adminToken: r.adminToken,
          preset: p,
          region,
          openedBy: uid,
          at: Date.now()
        };
        this.browser = info;
        this.focus = 'browser';
        await this.ctx.storage.put({ browser: info, focus: this.focus });
        this.broadcast({ t: 'browser', info, by: uid });
        return { ok: true as const, info };
      })().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  async closeBrowser(key: string, uid: string): Promise<boolean> {
    if (!(await this.verify(key))) return false;
    const b = this.browser;
    if (b) await hbEnd(this.env, b.sid);
    await this.clearBrowser(uid);
    return true;
  }

  /** الموقع بيبلّغ إن المتصفح مش راضي يفتح — بنتأكد من Hyperbeam */
  async checkBrowser(key: string): Promise<boolean> {
    if (!(await this.verify(key))) return false;
    if (this.browser && (await hbAlive(this.env, this.browser.sid)) === false) await this.clearBrowser(null);
    return true;
  }

  /* ================= WebSocket ================= */

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const key = new URL(request.url).searchParams.get('k') || '';
    if (!(await this.verify(key))) return new Response('forbidden', { status: 403 });
    if (this.ctx.getWebSockets().length >= 40) return new Response('room full', { status: 429 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== 'string' || raw.length > 64 * 1024) return;
    const msg = parseClientMessage(raw);
    if (!msg) return;
    const me = ws.deserializeAttachment() as Attachment | null;
    if (msg.t === 'hello') return this.onHello(ws, msg);
    if (!me) return;
    await this.onMessage(ws, me, msg);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.onLeave(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      /* اتقفل خلاص */
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.onLeave(ws);
  }

  override async alarm(): Promise<void> {
    if (!this.meta || this.online().size > 0) return;
    // لو الأوضة فاضية والمتصفح خلص، نشيله من الحالة
    if (this.browser && (await hbAlive(this.env, this.browser.sid)) === false) {
      await this.clearBrowser(null);
    }
    const last = ((await this.ctx.storage.get('lastActive')) as number) ?? this.meta.createdAt;
    const idle = Date.now() - last;
    if (idle >= IDLE_DELETE_MS) return this.wipe(null);
    await this.ctx.storage.setAlarm(Date.now() + (this.browser ? BROWSER_CHECK_MS : IDLE_DELETE_MS - idle));
  }

  /* ================= منطق الرسايل ================= */

  private async onHello(ws: WebSocket, msg: Extract<ClientMessage, { t: 'hello' }>) {
    if (msg.v !== PROTOCOL_VERSION) {
      this.send(ws, { t: 'error', code: 'version' });
      ws.close(4002, 'version');
      return;
    }
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const a = other.deserializeAttachment() as Attachment | null;
      if (a?.uid === msg.uid) {
        try {
          other.close(4001, 'replaced');
        } catch {
          /* */
        }
      }
    }
    ws.serializeAttachment({ uid: msg.uid, name: msg.name, g: msg.g } satisfies Attachment);
    this.members.set(msg.uid, { name: msg.name, g: msg.g, seen: Date.now() });
    if (this.members.size > MAX_MEMBERS) {
      const oldest = [...this.members.entries()].sort((a, b) => a[1].seen - b[1].seen)[0];
      if (oldest) this.members.delete(oldest[0]);
    }
    await this.ctx.storage.put({ members: Object.fromEntries(this.members), lastActive: Date.now() });

    const sharerOnline = this.sharer && this.online().has(this.sharer) ? this.sharer : null;
    this.send(ws, {
      t: 'welcome',
      you: msg.uid,
      members: this.memberList(),
      media: this.media,
      pb: this.pb,
      chat: this.history(),
      browser: this.browser,
      sharer: sharerOnline,
      focus: this.focus === 'share' && !sharerOnline ? this.fallbackFocus() : this.focus,
      now: Date.now()
    });
    this.broadcast({ t: 'presence', members: this.memberList() }, ws);
  }

  private async onMessage(ws: WebSocket, me: Attachment, msg: ClientMessage) {
    const now = Date.now();
    switch (msg.t) {
      case 'time':
        this.send(ws, { t: 'time', c: msg.c, s: Date.now() });
        return;

      case 'chat': {
        const existing = this.sql.exec('SELECT id, uid, name, text, at FROM chat WHERE id = ?', msg.id).toArray()[0] as unknown as
          | ChatMessage
          | undefined;
        if (existing) {
          this.send(ws, { t: 'chat', m: existing }); // تأكيد للرسالة المكررة بعد إعادة الاتصال
          return;
        }
        const m: ChatMessage = { id: msg.id, uid: me.uid, name: me.name, text: msg.text, at: now };
        this.sql.exec('INSERT INTO chat (id, uid, name, text, at) VALUES (?, ?, ?, ?, ?)', m.id, m.uid, m.name, m.text, m.at);
        if (++this.chatInserts % 25 === 0) {
          this.sql.exec('DELETE FROM chat WHERE id NOT IN (SELECT id FROM chat ORDER BY at DESC LIMIT ?)', LIMITS.chatHistory);
        }
        this.broadcast({ t: 'chat', m });
        return;
      }

      case 'typing':
        this.broadcast({ t: 'typing', uid: me.uid }, ws);
        return;

      case 'rx':
        this.broadcast({ t: 'rx', uid: me.uid, e: msg.e }, ws);
        return;

      case 'media': {
        this.media = msg.src;
        this.pb = msg.src ? { p: false, ct: 0, at: now, by: me.uid, rev: ++this.rev } : null;
        this.focus = msg.src ? 'media' : this.fallbackFocus();
        await this.ctx.storage.put({ media: this.media, pb: this.pb, focus: this.focus });
        this.broadcast({ t: 'media', src: this.media, by: me.uid, pb: this.pb }, ws);
        return;
      }

      case 'pb': {
        if (!this.media) return;
        const at = Math.abs(msg.at - now) < 10_000 ? msg.at : now;
        this.pb = { p: msg.p, ct: msg.ct, at, by: me.uid, rev: ++this.rev };
        this.broadcast({ t: 'pb', pb: this.pb, hb: msg.hb }, ws);
        if (!msg.hb || now - this.lastPbSave > 15_000) {
          this.lastPbSave = now;
          await this.ctx.storage.put('pb', this.pb);
        }
        return;
      }

      case 'buf':
        this.broadcast({ t: 'buf', uid: me.uid, on: msg.on }, ws);
        return;

      case 'need':
        this.broadcast({ t: 'need', uid: me.uid }, ws);
        return;

      case 'share': {
        if (msg.on) {
          this.sharer = me.uid;
          this.focus = 'share';
        } else if (this.sharer === me.uid) {
          this.sharer = null;
          this.focus = this.fallbackFocus();
        } else return;
        await this.ctx.storage.put({ sharer: this.sharer, focus: this.focus });
        this.broadcast({ t: 'share', uid: me.uid, on: msg.on }, ws);
        return;
      }

      case 'rtc':
        for (const s of this.socketsOf(msg.to)) this.send(s, { t: 'rtc', from: me.uid, d: msg.d });
        return;

      case 'nav':
        this.broadcast({ t: 'nav', uid: me.uid, url: msg.url }, ws);
        return;

      case 'focus':
        await this.setFocus(msg.f, me.uid, false, ws);
        return;
    }
  }

  private async onLeave(ws: WebSocket) {
    const me = ws.deserializeAttachment() as Attachment | null;
    if (!me) return;
    const stillHere = this.socketsOf(me.uid).some(s => s !== ws);
    if (!stillHere && this.sharer === me.uid) {
      this.sharer = null;
      this.focus = this.fallbackFocus();
      await this.ctx.storage.put({ sharer: null, focus: this.focus });
      this.broadcast({ t: 'share', uid: me.uid, on: false }, ws);
    }
    this.broadcast({ t: 'presence', members: this.memberList(ws) }, ws);
    if (this.online(ws).size === 0) {
      await this.ctx.storage.put('lastActive', Date.now());
      await this.ctx.storage.setAlarm(Date.now() + (this.browser ? BROWSER_CHECK_MS : IDLE_DELETE_MS));
    }
  }

  /* ================= أدوات ================= */

  private async setFocus(f: Focus, uid: string, toAll: boolean, except?: WebSocket) {
    if (f === 'browser' && !this.browser) return;
    if (f === 'media' && !this.media) return;
    this.focus = f;
    await this.ctx.storage.put('focus', f);
    this.broadcast({ t: 'focus', f, by: uid }, toAll ? undefined : except);
  }

  private fallbackFocus(): Focus {
    return this.browser ? 'browser' : this.media ? 'media' : null;
  }

  private async clearBrowser(by: string | null) {
    if (!this.browser) return;
    this.browser = null;
    if (this.focus === 'browser') this.focus = this.fallbackFocus();
    await this.ctx.storage.put({ browser: null, focus: this.focus });
    this.broadcast({ t: 'browser', info: null, by });
  }

  private history(): ChatMessage[] {
    const rows = this.sql
      .exec('SELECT id, uid, name, text, at FROM chat ORDER BY at DESC LIMIT ?', LIMITS.chatHistory)
      .toArray() as unknown as ChatMessage[];
    return rows.reverse();
  }

  private online(except?: WebSocket): Set<string> {
    const set = new Set<string>();
    for (const s of this.ctx.getWebSockets()) {
      if (s === except || s.readyState !== WebSocket.OPEN) continue;
      const a = s.deserializeAttachment() as Attachment | null;
      if (a) set.add(a.uid);
    }
    return set;
  }

  private memberList(except?: WebSocket): Member[] {
    const on = this.online(except);
    return [...this.members.entries()]
      .map(([uid, m]) => ({ uid, name: m.name, g: m.g, online: on.has(uid) }))
      .sort((a, b) => Number(b.online) - Number(a.online));
  }

  private socketsOf(uid: string): WebSocket[] {
    return this.ctx.getWebSockets().filter(s => (s.deserializeAttachment() as Attachment | null)?.uid === uid);
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* الاتصال اتقفل */
    }
  }

  private broadcast(msg: ServerMessage, except?: WebSocket) {
    const data = JSON.stringify(msg);
    for (const s of this.ctx.getWebSockets()) {
      if (s === except) continue;
      if (!s.deserializeAttachment()) continue;
      try {
        s.send(data);
      } catch {
        /* */
      }
    }
  }
}
import { DurableObject } from 'cloudflare:workers';
import {
  BROWSER_PRESETS,
  LIMITS,
  PROTOCOL_VERSION,
  parseClientMessage,
  type BrowserInfo,
  type BrowserPreset,
  type ChatMessage,
  type ClientMessage,
  type Focus,
  type Gender,
  type MediaSource,
  type Member,
  type Playback,
  type ServerMessage
} from '@cinema/shared';
import type { Env } from './env';
import { hbAlive, hbCreate, hbEnd } from './hyperbeam';
import { safeEqual } from './util';

interface Attachment {
  uid: string;
  name: string;
  g: Gender;
}

interface Meta {
  code: string;
  key: string;
  createdAt: number;
}

type StoredMember = { name: string; g: Gender; seen: number };

const MAX_MEMBERS = 12;
/** الأوضة اللي محدش دخلها المدة دي بتتمسح لوحدها بكل اللي فيها */
const IDLE_DELETE_MS = 30 * 24 * 60 * 60_000;
const BROWSER_CHECK_MS = 6 * 60_000;

/**
 * أوضة واحدة = Durable Object واحد.
 * كل الرسايل بتعدي من هنا، فمفيش اعتماد على اتصال مباشر بين الأجهزة.
 * الحالة (الشات، اللي شغال، المتصفح) متخزنة، فأي حد يدخل أو يرجع بياخدها فوراً.
 */
export class Room extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta | null = null;
  private members = new Map<string, StoredMember>();
  private media: MediaSource | null = null;
  private pb: Playback | null = null;
  private browser: BrowserInfo | null = null;
  private sharer: string | null = null;
  private focus: Focus = null;
  private rev = 0;
  private lastPbSave = 0;
  private chatInserts = 0;
  private opening: Promise<{ ok: true; info: BrowserInfo } | { ok: false; error: string; status?: number }> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // ping/pong من غير ما الأوضة تصحى — بيخلي الاتصال حي ومن غير تكلفة
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(
        'CREATE TABLE IF NOT EXISTS chat (id TEXT PRIMARY KEY, uid TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)'
      );
      this.sql.exec('CREATE INDEX IF NOT EXISTS chat_at ON chat(at)');
      const m = await ctx.storage.get(['meta', 'members', 'media', 'pb', 'browser', 'sharer', 'focus']);
      this.meta = (m.get('meta') as Meta) ?? null;
      this.members = new Map(Object.entries((m.get('members') as Record<string, StoredMember>) ?? {}));
      this.media = (m.get('media') as MediaSource) ?? null;
      this.pb = (m.get('pb') as Playback) ?? null;
      this.browser = (m.get('browser') as BrowserInfo) ?? null;
      this.sharer = (m.get('sharer') as string) ?? null;
      this.focus = (m.get('focus') as Focus) ?? null;
      this.rev = this.pb?.rev ?? 0;
    });
  }

  /* ================= RPC من الـ Worker ================= */

  async init(code: string, key: string): Promise<boolean> {
    if (this.meta) return false;
    this.meta = { code, key, createdAt: Date.now() };
    await this.ctx.storage.put('meta', this.meta);
    return true;
  }

  /** مسح نهائي: الشات والحالة والمفتاح، وكل اللي جوه بيطلعوا */
  async destroy(key: string, uid: string): Promise<boolean> {
    if (!(await this.verify(key))) return false;
    await this.wipe(uid);
    return true;
  }

  private async wipe(by: string | null) {
    if (this.browser) await hbEnd(this.env, this.browser.sid);
    const data = JSON.stringify({ t: 'deleted', by } satisfies ServerMessage);
    for (const s of this.ctx.getWebSockets()) {
      try {
        s.send(data);
        s.close(4004, 'deleted');
      } catch {
        /* */
      }
    }
    await this.ctx.storage.deleteAlarm();
    try {
      this.sql.exec('DROP TABLE IF EXISTS chat');
    } catch {
      /* */
    }
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.members = new Map();
    this.media = null;
    this.pb = null;
    this.browser = null;
    this.sharer = null;
    this.focus = null;
  }

  async verify(key: string): Promise<boolean> {
    return !!this.meta && safeEqual(key, this.meta.key);
  }

  async openBrowser(key: string, uid: string, preset: string, region: string) {
    if (!(await this.verify(key))) return { ok: false as const, error: 'key' };
    if (!this.env.HB_API_KEY) return { ok: false as const, error: 'no_hb' };
    const p: BrowserPreset = (BROWSER_PRESETS as readonly string[]).includes(preset) ? (preset as BrowserPreset) : 'movie';

    if (this.browser) {
      const alive = await hbAlive(this.env, this.browser.sid);
      if (alive !== false && this.browser) {
        await this.setFocus('browser', uid, true);
        return { ok: true as const, info: this.browser };
      }
      await this.clearBrowser(null);
    }

    if (!this.opening) {
      this.opening = (async () => {
        const r = await hbCreate(this.env, 'cinema-' + this.meta!.code, p, region);
        if (!r.ok) return { ok: false as const, error: 'hyperbeam', status: r.status };
        const info: BrowserInfo = {
          sid: r.sid,
          embedUrl: r.embedUrl,
          adminToken: r.adminToken,
          preset: p,
          region,
          openedBy: uid,
          at: Date.now()
        };
        this.browser = info;
        this.focus = 'browser';
        await this.ctx.storage.put({ browser: info, focus: this.focus });
        this.broadcast({ t: 'browser', info, by: uid });
        return { ok: true as const, info };
      })().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  async closeBrowser(key: string, uid: string): Promise<boolean> {
    if (!(await this.verify(key))) return false;
    const b = this.browser;
    if (b) await hbEnd(this.env, b.sid);
    await this.clearBrowser(uid);
    return true;
  }

  /** الموقع بيبلّغ إن المتصفح مش راضي يفتح — بنتأكد من Hyperbeam */
  async checkBrowser(key: string): Promise<boolean> {
    if (!(await this.verify(key))) return false;
    if (this.browser && (await hbAlive(this.env, this.browser.sid)) === false) await this.clearBrowser(null);
    return true;
  }

  /* ================= WebSocket ================= */

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const key = new URL(request.url).searchParams.get('k') || '';
    if (!(await this.verify(key))) return new Response('forbidden', { status: 403 });
    if (this.ctx.getWebSockets().length >= 40) return new Response('room full', { status: 429 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== 'string' || raw.length > 64 * 1024) return;
    const msg = parseClientMessage(raw);
    if (!msg) return;
    const me = ws.deserializeAttachment() as Attachment | null;
    if (msg.t === 'hello') return this.onHello(ws, msg);
    if (!me) return;
    await this.onMessage(ws, me, msg);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.onLeave(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      /* اتقفل خلاص */
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.onLeave(ws);
  }

  override async alarm(): Promise<void> {
    if (!this.meta || this.online().size > 0) return;
    // لو الأوضة فاضية والمتصفح خلص، نشيله من الحالة
    if (this.browser && (await hbAlive(this.env, this.browser.sid)) === false) {
      await this.clearBrowser(null);
    }
    const last = ((await this.ctx.storage.get('lastActive')) as number) ?? this.meta.createdAt;
    const idle = Date.now() - last;
    if (idle >= IDLE_DELETE_MS) return this.wipe(null);
    await this.ctx.storage.setAlarm(Date.now() + (this.browser ? BROWSER_CHECK_MS : IDLE_DELETE_MS - idle));
  }

  /* ================= منطق الرسايل ================= */

  private async onHello(ws: WebSocket, msg: Extract<ClientMessage, { t: 'hello' }>) {
    if (msg.v !== PROTOCOL_VERSION) {
      this.send(ws, { t: 'error', code: 'version' });
      ws.close(4002, 'version');
      return;
    }
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const a = other.deserializeAttachment() as Attachment | null;
      if (a?.uid === msg.uid) {
        try {
          other.close(4001, 'replaced');
        } catch {
          /* */
        }
      }
    }
    ws.serializeAttachment({ uid: msg.uid, name: msg.name, g: msg.g } satisfies Attachment);
    this.members.set(msg.uid, { name: msg.name, g: msg.g, seen: Date.now() });
    if (this.members.size > MAX_MEMBERS) {
      const oldest = [...this.members.entries()].sort((a, b) => a[1].seen - b[1].seen)[0];
      if (oldest) this.members.delete(oldest[0]);
    }
    await this.ctx.storage.put({ members: Object.fromEntries(this.members), lastActive: Date.now() });

    const sharerOnline = this.sharer && this.online().has(this.sharer) ? this.sharer : null;
    this.send(ws, {
      t: 'welcome',
      you: msg.uid,
      members: this.memberList(),
      media: this.media,
      pb: this.pb,
      chat: this.history(),
      browser: this.browser,
      sharer: sharerOnline,
      focus: this.focus === 'share' && !sharerOnline ? this.fallbackFocus() : this.focus,
      now: Date.now()
    });
    this.broadcast({ t: 'presence', members: this.memberList() }, ws);
  }

  private async onMessage(ws: WebSocket, me: Attachment, msg: ClientMessage) {
    const now = Date.now();
    switch (msg.t) {
      case 'time':
        this.send(ws, { t: 'time', c: msg.c, s: Date.now() });
        return;

      case 'chat': {
        const existing = this.sql.exec('SELECT id, uid, name, text, at FROM chat WHERE id = ?', msg.id).toArray()[0] as unknown as
          | ChatMessage
          | undefined;
        if (existing) {
          this.send(ws, { t: 'chat', m: existing }); // تأكيد للرسالة المكررة بعد إعادة الاتصال
          return;
        }
        const m: ChatMessage = { id: msg.id, uid: me.uid, name: me.name, text: msg.text, at: now };
        this.sql.exec('INSERT INTO chat (id, uid, name, text, at) VALUES (?, ?, ?, ?, ?)', m.id, m.uid, m.name, m.text, m.at);
        if (++this.chatInserts % 25 === 0) {
          this.sql.exec('DELETE FROM chat WHERE id NOT IN (SELECT id FROM chat ORDER BY at DESC LIMIT ?)', LIMITS.chatHistory);
        }
        this.broadcast({ t: 'chat', m });
        return;
      }

      case 'typing':
        this.broadcast({ t: 'typing', uid: me.uid }, ws);
        return;

      case 'rx':
        this.broadcast({ t: 'rx', uid: me.uid, e: msg.e }, ws);
        return;

      case 'media': {
        this.media = msg.src;
        this.pb = msg.src ? { p: false, ct: 0, at: now, by: me.uid, rev: ++this.rev } : null;
        this.focus = msg.src ? 'media' : this.fallbackFocus();
        await this.ctx.storage.put({ media: this.media, pb: this.pb, focus: this.focus });
        this.broadcast({ t: 'media', src: this.media, by: me.uid, pb: this.pb }, ws);
        return;
      }

      case 'pb': {
        if (!this.media) return;
        const at = Math.abs(msg.at - now) < 10_000 ? msg.at : now;
        this.pb = { p: msg.p, ct: msg.ct, at, by: me.uid, rev: ++this.rev };
        this.broadcast({ t: 'pb', pb: this.pb, hb: msg.hb }, ws);
        if (!msg.hb || now - this.lastPbSave > 15_000) {
          this.lastPbSave = now;
          await this.ctx.storage.put('pb', this.pb);
        }
        return;
      }

      case 'buf':
        this.broadcast({ t: 'buf', uid: me.uid, on: msg.on }, ws);
        return;

      case 'need':
        this.broadcast({ t: 'need', uid: me.uid }, ws);
        return;

      case 'share': {
        if (msg.on) {
          this.sharer = me.uid;
          this.focus = 'share';
        } else if (this.sharer === me.uid) {
          this.sharer = null;
          this.focus = this.fallbackFocus();
        } else return;
        await this.ctx.storage.put({ sharer: this.sharer, focus: this.focus });
        this.broadcast({ t: 'share', uid: me.uid, on: msg.on }, ws);
        return;
      }

      case 'rtc':
        for (const s of this.socketsOf(msg.to)) this.send(s, { t: 'rtc', from: me.uid, d: msg.d });
        return;

      case 'nav':
        this.broadcast({ t: 'nav', uid: me.uid, url: msg.url }, ws);
        return;

      case 'focus':
        await this.setFocus(msg.f, me.uid, false, ws);
        return;
    }
  }

  private async onLeave(ws: WebSocket) {
    const me = ws.deserializeAttachment() as Attachment | null;
    if (!me) return;
    const stillHere = this.socketsOf(me.uid).some(s => s !== ws);
    if (!stillHere && this.sharer === me.uid) {
      this.sharer = null;
      this.focus = this.fallbackFocus();
      await this.ctx.storage.put({ sharer: null, focus: this.focus });
      this.broadcast({ t: 'share', uid: me.uid, on: false }, ws);
    }
    this.broadcast({ t: 'presence', members: this.memberList(ws) }, ws);
    if (this.online(ws).size === 0) {
      await this.ctx.storage.put('lastActive', Date.now());
      await this.ctx.storage.setAlarm(Date.now() + (this.browser ? BROWSER_CHECK_MS : IDLE_DELETE_MS));
    }
  }

  /* ================= أدوات ================= */

  private async setFocus(f: Focus, uid: string, toAll: boolean, except?: WebSocket) {
    if (f === 'browser' && !this.browser) return;
    if (f === 'media' && !this.media) return;
    this.focus = f;
    await this.ctx.storage.put('focus', f);
    this.broadcast({ t: 'focus', f, by: uid }, toAll ? undefined : except);
  }

  private fallbackFocus(): Focus {
    return this.browser ? 'browser' : this.media ? 'media' : null;
  }

  private async clearBrowser(by: string | null) {
    if (!this.browser) return;
    this.browser = null;
    if (this.focus === 'browser') this.focus = this.fallbackFocus();
    await this.ctx.storage.put({ browser: null, focus: this.focus });
    this.broadcast({ t: 'browser', info: null, by });
  }

  private history(): ChatMessage[] {
    const rows = this.sql
      .exec('SELECT id, uid, name, text, at FROM chat ORDER BY at DESC LIMIT ?', LIMITS.chatHistory)
      .toArray() as unknown as ChatMessage[];
    return rows.reverse();
  }

  private online(except?: WebSocket): Set<string> {
    const set = new Set<string>();
    for (const s of this.ctx.getWebSockets()) {
      if (s === except || s.readyState !== WebSocket.OPEN) continue;
      const a = s.deserializeAttachment() as Attachment | null;
      if (a) set.add(a.uid);
    }
    return set;
  }

  private memberList(except?: WebSocket): Member[] {
    const on = this.online(except);
    return [...this.members.entries()]
      .map(([uid, m]) => ({ uid, name: m.name, g: m.g, online: on.has(uid) }))
      .sort((a, b) => Number(b.online) - Number(a.online));
  }

  private socketsOf(uid: string): WebSocket[] {
    return this.ctx.getWebSockets().filter(s => (s.deserializeAttachment() as Attachment | null)?.uid === uid);
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* الاتصال اتقفل */
    }
  }

  private broadcast(msg: ServerMessage, except?: WebSocket) {
    const data = JSON.stringify(msg);
    for (const s of this.ctx.getWebSockets()) {
      if (s === except) continue;
      if (!s.deserializeAttachment()) continue;
      try {
        s.send(data);
      } catch {
        /* */
      }
    }
  }
}
import { DurableObject } from 'cloudflare:workers';
import {
  BROWSER_PRESETS,
  LIMITS,
  PROTOCOL_VERSION,
  parseClientMessage,
  type BrowserInfo,
  type BrowserPreset,
  type ChatMessage,
  type ClientMessage,
  type Focus,
  type Gender,
  type MediaSource,
  type Member,
  type Playback,
  type ServerMessage
} from '@cinema/shared';
import type { Env } from './env';
import { hbAlive, hbCreate, hbEnd } from './hyperbeam';
import { safeEqual } from './util';

interface Attachment {
  uid: string;
  name: string;
  g: Gender;
}

interface Meta {
  code: string;
  key: string;
  createdAt: number;
}

type StoredMember = { name: string; g: Gender; seen: number };

const MAX_MEMBERS = 12;

/**
 * أوضة واحدة = Durable Object واحد.
 * كل الرسايل بتعدي من هنا، فمفيش اعتماد على اتصال مباشر بين الأجهزة.
 * الحالة (الشات، اللي شغال، المتصفح) متخزنة، فأي حد يدخل أو يرجع بياخدها فوراً.
 */
export class Room extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta | null = null;
  private members = new Map<string, StoredMember>();
  private media: MediaSource | null = null;
  private pb: Playback | null = null;
  private browser: BrowserInfo | null = null;
  private sharer: string | null = null;
  private focus: Focus = null;
  private rev = 0;
  private lastPbSave = 0;
  private chatInserts = 0;
  private opening: Promise<{ ok: true; info: BrowserInfo } | { ok: false; error: string; status?: number }> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // ping/pong من غير ما الأوضة تصحى — بيخلي الاتصال حي ومن غير تكلفة
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(
        'CREATE TABLE IF NOT EXISTS chat (id TEXT PRIMARY KEY, uid TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)'
      );
      this.sql.exec('CREATE INDEX IF NOT EXISTS chat_at ON chat(at)');
      const m = await ctx.storage.get(['meta', 'members', 'media', 'pb', 'browser', 'sharer', 'focus']);
      this.meta = (m.get('meta') as Meta) ?? null;
      this.members = new Map(Object.entries((m.get('members') as Record<string, StoredMember>) ?? {}));
      this.media = (m.get('media') as MediaSource) ?? null;
      this.pb = (m.get('pb') as Playback) ?? null;
      this.browser = (m.get('browser') as BrowserInfo) ?? null;
      this.sharer = (m.get('sharer') as string) ?? null;
      this.focus = (m.get('focus') as Focus) ?? null;
      this.rev = this.pb?.rev ?? 0;
    });
  }

  /* ================= RPC من الـ Worker ================= */

  async init(code: string, key: string): Promise<boolean> {
    if (this.meta) return false;
    this.meta = { code, key, createdAt: Date.now() };
    await this.ctx.storage.put('meta', this.meta);
    return true;
  }

  async verify(key: string): Promise<boolean> {
    return !!this.meta && safeEqual(key, this.meta.key);
  }

  async openBrowser(key: string, uid: string, preset: string, region: string) {
    if (!(await this.verify(key))) return { ok: false as const, error: 'key' };
    if (!this.env.HB_API_KEY) return { ok: false as const, error: 'no_hb' };
    const p: BrowserPreset = (BROWSER_PRESETS as readonly string[]).includes(preset) ? (preset as BrowserPreset) : 'movie';

    if (this.browser) {
      const alive = await hbAlive(this.env, this.browser.sid);
      if (alive !== false && this.browser) {
        await this.setFocus('browser', uid, true);
        return { ok: true as const, info: this.browser };
      }
      await this.clearBrowser(null);
    }

    if (!this.opening) {
      this.opening = (async () => {
        const r = await hbCreate(this.env, 'cinema-' + this.meta!.code, p, region);
        if (!r.ok) return { ok: false as const, error: 'hyperbeam', status: r.status };
        const info: BrowserInfo = {
          sid: r.sid,
          embedUrl: r.embedUrl,
          adminToken: r.adminToken,
          preset: p,
          region,
          openedBy: uid,
          at: Date.now()
        };
        this.browser = info;
        this.focus = 'browser';
        await this.ctx.storage.put({ browser: info, focus: this.focus });
        this.broadcast({ t: 'browser', info, by: uid });
        return { ok: true as const, info };
      })().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  async closeBrowser(key: string, uid: string): Promise<boolean> {
    if (!(await this.verify(key))) return false;
    const b = this.browser;
    if (b) await hbEnd(this.env, b.sid);
    await this.clearBrowser(uid);
    return true;
  }

  /** الموقع بيبلّغ إن المتصفح مش راضي يفتح — بنتأكد من Hyperbeam */
  async checkBrowser(key: string): Promise<boolean> {
    if (!(await this.verify(key))) return false;
    if (this.browser && (await hbAlive(this.env, this.browser.sid)) === false) await this.clearBrowser(null);
    return true;
  }

  /* ================= WebSocket ================= */

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const key = new URL(request.url).searchParams.get('k') || '';
    if (!(await this.verify(key))) return new Response('forbidden', { status: 403 });
    if (this.ctx.getWebSockets().length >= 40) return new Response('room full', { status: 429 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== 'string' || raw.length > 64 * 1024) return;
    const msg = parseClientMessage(raw);
    if (!msg) return;
    const me = ws.deserializeAttachment() as Attachment | null;
    if (msg.t === 'hello') return this.onHello(ws, msg);
    if (!me) return;
    await this.onMessage(ws, me, msg);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.onLeave(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      /* اتقفل خلاص */
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.onLeave(ws);
  }

  override async alarm(): Promise<void> {
    // لو الأوضة فاضية والمتصفح خلص، نشيله من الحالة
    if (this.browser && this.online().size === 0 && (await hbAlive(this.env, this.browser.sid)) === false) {
      await this.clearBrowser(null);
    }
  }

  /* ================= منطق الرسايل ================= */

  private async onHello(ws: WebSocket, msg: Extract<ClientMessage, { t: 'hello' }>) {
    if (msg.v !== PROTOCOL_VERSION) {
      this.send(ws, { t: 'error', code: 'version' });
      ws.close(4002, 'version');
      return;
    }
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const a = other.deserializeAttachment() as Attachment | null;
      if (a?.uid === msg.uid) {
        try {
          other.close(4001, 'replaced');
        } catch {
          /* */
        }
      }
    }
    ws.serializeAttachment({ uid: msg.uid, name: msg.name, g: msg.g } satisfies Attachment);
    this.members.set(msg.uid, { name: msg.name, g: msg.g, seen: Date.now() });
    if (this.members.size > MAX_MEMBERS) {
      const oldest = [...this.members.entries()].sort((a, b) => a[1].seen - b[1].seen)[0];
      if (oldest) this.members.delete(oldest[0]);
    }
    await this.ctx.storage.put('members', Object.fromEntries(this.members));

    const sharerOnline = this.sharer && this.online().has(this.sharer) ? this.sharer : null;
    this.send(ws, {
      t: 'welcome',
      you: msg.uid,
      members: this.memberList(),
      media: this.media,
      pb: this.pb,
      chat: this.history(),
      browser: this.browser,
      sharer: sharerOnline,
      focus: this.focus === 'share' && !sharerOnline ? this.fallbackFocus() : this.focus,
      now: Date.now()
    });
    this.broadcast({ t: 'presence', members: this.memberList() }, ws);
  }

  private async onMessage(ws: WebSocket, me: Attachment, msg: ClientMessage) {
    const now = Date.now();
    switch (msg.t) {
      case 'time':
        this.send(ws, { t: 'time', c: msg.c, s: Date.now() });
        return;

      case 'chat': {
        const existing = this.sql.exec('SELECT id, uid, name, text, at FROM chat WHERE id = ?', msg.id).toArray()[0] as unknown as
          | ChatMessage
          | undefined;
        if (existing) {
          this.send(ws, { t: 'chat', m: existing }); // تأكيد للرسالة المكررة بعد إعادة الاتصال
          return;
        }
        const m: ChatMessage = { id: msg.id, uid: me.uid, name: me.name, text: msg.text, at: now };
        this.sql.exec('INSERT INTO chat (id, uid, name, text, at) VALUES (?, ?, ?, ?, ?)', m.id, m.uid, m.name, m.text, m.at);
        if (++this.chatInserts % 25 === 0) {
          this.sql.exec('DELETE FROM chat WHERE id NOT IN (SELECT id FROM chat ORDER BY at DESC LIMIT ?)', LIMITS.chatHistory);
        }
        this.broadcast({ t: 'chat', m });
        return;
      }

      case 'typing':
        this.broadcast({ t: 'typing', uid: me.uid }, ws);
        return;

      case 'rx':
        this.broadcast({ t: 'rx', uid: me.uid, e: msg.e }, ws);
        return;

      case 'media': {
        this.media = msg.src;
        this.pb = msg.src ? { p: false, ct: 0, at: now, by: me.uid, rev: ++this.rev } : null;
        this.focus = msg.src ? 'media' : this.fallbackFocus();
        await this.ctx.storage.put({ media: this.media, pb: this.pb, focus: this.focus });
        this.broadcast({ t: 'media', src: this.media, by: me.uid, pb: this.pb }, ws);
        return;
      }

      case 'pb': {
        if (!this.media) return;
        const at = Math.abs(msg.at - now) < 10_000 ? msg.at : now;
        this.pb = { p: msg.p, ct: msg.ct, at, by: me.uid, rev: ++this.rev };
        this.broadcast({ t: 'pb', pb: this.pb, hb: msg.hb }, ws);
        if (!msg.hb || now - this.lastPbSave > 15_000) {
          this.lastPbSave = now;
          await this.ctx.storage.put('pb', this.pb);
        }
        return;
      }

      case 'buf':
        this.broadcast({ t: 'buf', uid: me.uid, on: msg.on }, ws);
        return;

      case 'need':
        this.broadcast({ t: 'need', uid: me.uid }, ws);
        return;

      case 'share': {
        if (msg.on) {
          this.sharer = me.uid;
          this.focus = 'share';
        } else if (this.sharer === me.uid) {
          this.sharer = null;
          this.focus = this.fallbackFocus();
        } else return;
        await this.ctx.storage.put({ sharer: this.sharer, focus: this.focus });
        this.broadcast({ t: 'share', uid: me.uid, on: msg.on }, ws);
        return;
      }

      case 'rtc':
        for (const s of this.socketsOf(msg.to)) this.send(s, { t: 'rtc', from: me.uid, d: msg.d });
        return;

      case 'nav':
        this.broadcast({ t: 'nav', uid: me.uid, url: msg.url }, ws);
        return;

      case 'focus':
        await this.setFocus(msg.f, me.uid, false, ws);
        return;
    }
  }

  private async onLeave(ws: WebSocket) {
    const me = ws.deserializeAttachment() as Attachment | null;
    if (!me) return;
    const stillHere = this.socketsOf(me.uid).some(s => s !== ws);
    if (!stillHere && this.sharer === me.uid) {
      this.sharer = null;
      this.focus = this.fallbackFocus();
      await this.ctx.storage.put({ sharer: null, focus: this.focus });
      this.broadcast({ t: 'share', uid: me.uid, on: false }, ws);
    }
    this.broadcast({ t: 'presence', members: this.memberList(ws) }, ws);
    if (this.browser && this.online(ws).size === 0) {
      await this.ctx.storage.setAlarm(Date.now() + 6 * 60_000);
    }
  }

  /* ================= أدوات ================= */

  private async setFocus(f: Focus, uid: string, toAll: boolean, except?: WebSocket) {
    if (f === 'browser' && !this.browser) return;
    if (f === 'media' && !this.media) return;
    this.focus = f;
    await this.ctx.storage.put('focus', f);
    this.broadcast({ t: 'focus', f, by: uid }, toAll ? undefined : except);
  }

  private fallbackFocus(): Focus {
    return this.browser ? 'browser' : this.media ? 'media' : null;
  }

  private async clearBrowser(by: string | null) {
    if (!this.browser) return;
    this.browser = null;
    if (this.focus === 'browser') this.focus = this.fallbackFocus();
    await this.ctx.storage.put({ browser: null, focus: this.focus });
    this.broadcast({ t: 'browser', info: null, by });
  }

  private history(): ChatMessage[] {
    const rows = this.sql
      .exec('SELECT id, uid, name, text, at FROM chat ORDER BY at DESC LIMIT ?', LIMITS.chatHistory)
      .toArray() as unknown as ChatMessage[];
    return rows.reverse();
  }

  private online(except?: WebSocket): Set<string> {
    const set = new Set<string>();
    for (const s of this.ctx.getWebSockets()) {
      if (s === except || s.readyState !== WebSocket.OPEN) continue;
      const a = s.deserializeAttachment() as Attachment | null;
      if (a) set.add(a.uid);
    }
    return set;
  }

  private memberList(except?: WebSocket): Member[] {
    const on = this.online(except);
    return [...this.members.entries()]
      .map(([uid, m]) => ({ uid, name: m.name, g: m.g, online: on.has(uid) }))
      .sort((a, b) => Number(b.online) - Number(a.online));
  }

  private socketsOf(uid: string): WebSocket[] {
    return this.ctx.getWebSockets().filter(s => (s.deserializeAttachment() as Attachment | null)?.uid === uid);
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* الاتصال اتقفل */
    }
  }

  private broadcast(msg: ServerMessage, except?: WebSocket) {
    const data = JSON.stringify(msg);
    for (const s of this.ctx.getWebSockets()) {
      if (s === except) continue;
      if (!s.deserializeAttachment()) continue;
      try {
        s.send(data);
      } catch {
        /* */
      }
    }
  }
}
