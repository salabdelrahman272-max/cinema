import { ROOM_CODE_RE, ROOM_KEY_RE, isId, newRoomCode, newRoomKey } from '@cinema/shared';
import type { Env } from './env';
import { iceServers } from './turn';
import { corsHeaders, json, readJson, safeEqual } from './util';

export { Room } from './room';

const roomStub = (env: Env, code: string) => env.ROOMS.get(env.ROOMS.idFromName(code));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const cors = corsHeaders(request.headers.get('Origin'), env.ALLOWED_ORIGINS);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const res = await route(request, env, url);
      if (res.status === 101) return res;
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
      return out;
    } catch (e) {
      console.error('api error', e);
      return json({ error: 'server' }, 500, cors);
    }
  }
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (parts[1] === 'health') {
    return json({ ok: true, browser: !!env.HB_API_KEY, turn: !!(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN), pass: !!env.CINEMA_PASS });
  }

  // POST /api/rooms  { pass }  → أوضة جديدة
  if (parts[1] === 'rooms' && parts.length === 2 && request.method === 'POST') {
    if (!env.CINEMA_PASS) return json({ error: 'no_pass_configured' }, 500);
    const body = await readJson<{ pass?: string }>(request);
    if (!body || typeof body.pass !== 'string' || !safeEqual(body.pass, env.CINEMA_PASS)) {
      await new Promise(r => setTimeout(r, 400)); // يبطّئ التخمين
      return json({ error: 'pass' }, 401);
    }
    for (let i = 0; i < 5; i++) {
      const code = newRoomCode();
      const key = newRoomKey();
      if (await roomStub(env, code).init(code, key)) return json({ code, key }, 201);
    }
    return json({ error: 'busy' }, 503);
  }

  // /api/rooms/:code/...
  if (parts[1] !== 'rooms' || parts.length < 4) return json({ error: 'not_found' }, 404);
  const code = parts[2];
  if (!ROOM_CODE_RE.test(code)) return json({ error: 'room' }, 400);
  const stub = roomStub(env, code);
  const action = parts.slice(3).join('/');

  if (action === 'ws') {
    if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'upgrade' }, 426);
    const k = url.searchParams.get('k') || '';
    if (!ROOM_KEY_RE.test(k)) return json({ error: 'key' }, 403);
    return stub.fetch(request);
  }

  const k = request.method === 'GET' ? url.searchParams.get('k') || '' : '';
  const body = request.method === 'POST' ? await readJson<Record<string, unknown>>(request) : null;
  const key = String((body?.k as string) ?? k);
  if (!ROOM_KEY_RE.test(key)) return json({ error: 'key' }, 403);

  if (action === 'check' && request.method === 'GET') {
    return (await stub.verify(key)) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  if (action === 'ice' && request.method === 'GET') {
    if (!(await stub.verify(key))) return json({ error: 'key' }, 403);
    return json(await iceServers(env));
  }

  if (action === 'browser' && request.method === 'POST') {
    const uid = String(body?.uid ?? '');
    if (!isId(uid)) return json({ error: 'uid' }, 400);
    const r = await stub.openBrowser(key, uid, String(body?.preset ?? 'movie'), String(body?.region ?? 'EU'));
    if (r.ok) return json({ info: r.info });
    const status = r.error === 'key' ? 403 : r.error === 'no_hb' ? 501 : 502;
    return json({ error: r.error, upstream: 'status' in r ? r.status : undefined }, status);
  }

  if (action === 'browser/close' && request.method === 'POST') {
    const uid = String(body?.uid ?? '');
    return (await stub.closeBrowser(key, isId(uid) ? uid : '')) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  if (action === 'delete' && request.method === 'POST') {
    const uid = String(body?.uid ?? '');
    return (await stub.destroy(key, isId(uid) ? uid : '')) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  if (action === 'browser/check' && request.method === 'POST') {
    return (await stub.checkBrowser(key)) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  return json({ error: 'not_found' }, 404);
}
import { ROOM_CODE_RE, ROOM_KEY_RE, isId, newRoomCode, newRoomKey } from '@cinema/shared';
import type { Env } from './env';
import { iceServers } from './turn';
import { corsHeaders, json, readJson, safeEqual } from './util';

export { Room } from './room';

const roomStub = (env: Env, code: string) => env.ROOMS.get(env.ROOMS.idFromName(code));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const cors = corsHeaders(request.headers.get('Origin'), env.ALLOWED_ORIGINS);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const res = await route(request, env, url);
      if (res.status === 101) return res;
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
      return out;
    } catch (e) {
      console.error('api error', e);
      return json({ error: 'server' }, 500, cors);
    }
  }
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (parts[1] === 'health') {
    return json({ ok: true, browser: !!env.HB_API_KEY, turn: !!(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN), pass: !!env.CINEMA_PASS });
  }

  // POST /api/rooms  { pass }  → أوضة جديدة
  if (parts[1] === 'rooms' && parts.length === 2 && request.method === 'POST') {
    if (!env.CINEMA_PASS) return json({ error: 'no_pass_configured' }, 500);
    const body = await readJson<{ pass?: string }>(request);
    if (!body || typeof body.pass !== 'string' || !safeEqual(body.pass, env.CINEMA_PASS)) {
      await new Promise(r => setTimeout(r, 400)); // يبطّئ التخمين
      return json({ error: 'pass' }, 401);
    }
    for (let i = 0; i < 5; i++) {
      const code = newRoomCode();
      const key = newRoomKey();
      if (await roomStub(env, code).init(code, key)) return json({ code, key }, 201);
    }
    return json({ error: 'busy' }, 503);
  }

  // /api/rooms/:code/...
  if (parts[1] !== 'rooms' || parts.length < 4) return json({ error: 'not_found' }, 404);
  const code = parts[2];
  if (!ROOM_CODE_RE.test(code)) return json({ error: 'room' }, 400);
  const stub = roomStub(env, code);
  const action = parts.slice(3).join('/');

  if (action === 'ws') {
    if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'upgrade' }, 426);
    const k = url.searchParams.get('k') || '';
    if (!ROOM_KEY_RE.test(k)) return json({ error: 'key' }, 403);
    return stub.fetch(request);
  }

  const k = request.method === 'GET' ? url.searchParams.get('k') || '' : '';
  const body = request.method === 'POST' ? await readJson<Record<string, unknown>>(request) : null;
  const key = String((body?.k as string) ?? k);
  if (!ROOM_KEY_RE.test(key)) return json({ error: 'key' }, 403);

  if (action === 'check' && request.method === 'GET') {
    return (await stub.verify(key)) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  if (action === 'ice' && request.method === 'GET') {
    if (!(await stub.verify(key))) return json({ error: 'key' }, 403);
    return json(await iceServers(env));
  }

  if (action === 'browser' && request.method === 'POST') {
    const uid = String(body?.uid ?? '');
    if (!isId(uid)) return json({ error: 'uid' }, 400);
    const r = await stub.openBrowser(key, uid, String(body?.preset ?? 'movie'), String(body?.region ?? 'EU'));
    if (r.ok) return json({ info: r.info });
    const status = r.error === 'key' ? 403 : r.error === 'no_hb' ? 501 : 502;
    return json({ error: r.error, upstream: 'status' in r ? r.status : undefined }, status);
  }

  if (action === 'browser/close' && request.method === 'POST') {
    const uid = String(body?.uid ?? '');
    return (await stub.closeBrowser(key, isId(uid) ? uid : '')) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  if (action === 'browser/check' && request.method === 'POST') {
    return (await stub.checkBrowser(key)) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  return json({ error: 'not_found' }, 404);
}
