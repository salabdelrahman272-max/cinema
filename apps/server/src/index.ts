import { ROOM_CODE_RE, ROOM_KEY_RE, cleanName, newId, newRoomCode, newRoomKey, type Gender } from '@cinema/shared';
import { EMAIL_RE, currentUser, dir, hashPassword, readCookie, sessionCookie, sha256, startSession, verifyPassword } from './auth';
import { MAX_ROOMS_PER_USER, type PublicUser } from './directory';
import type { Env } from './env';
import { iceServers } from './turn';
import { corsHeaders, json, readJson } from './util';

export { CinemaRoom } from './room';
export { Directory } from './directory';

const roomStub = (env: Env, code: string) => env.ROOMS.get(env.ROOMS.idFromName(code));
const slow = () => new Promise(r => setTimeout(r, 300 + Math.random() * 300)); // يبطّئ التخمين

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

const pub = (u: PublicUser) => ({ id: u.id, email: u.email, name: u.name, g: u.g });

async function auth(request: Request, env: Env, parts: string[]): Promise<Response> {
  const action = parts[2];
  const body = request.method === 'POST' ? await readJson<Record<string, unknown>>(request) : null;

  if (action === 'signup' && request.method === 'POST') {
    const email = String(body?.email ?? '').trim().toLowerCase();
    const password = String(body?.password ?? '');
    const name = cleanName(body?.name);
    const g: Gender = body?.g === 'f' ? 'f' : 'm';
    if (!EMAIL_RE.test(email) || email.length > 254) return json({ error: 'email' }, 400);
    if (password.length < 8 || password.length > 200) return json({ error: 'password' }, 400);
    if (!name) return json({ error: 'name' }, 400);
    const { hash, salt } = await hashPassword(password);
    const id = newId();
    if (!(await dir(env).createUser({ id, email, name, g, hash, salt }))) {
      await slow();
      return json({ error: 'taken' }, 409);
    }
    const cookie = await startSession(env, id);
    return json({ user: { id, email, name, g } }, 201, { 'Set-Cookie': cookie });
  }

  if (action === 'login' && request.method === 'POST') {
    const email = String(body?.email ?? '').trim().toLowerCase();
    const password = String(body?.password ?? '');
    if (!EMAIL_RE.test(email) || !password || password.length > 200) return json({ error: 'bad' }, 400);
    const c = await dir(env).credentials(email);
    if (c.locked) return json({ error: 'locked' }, 429);
    const ok = c.user ? await verifyPassword(password, c.user.hash, c.user.salt) : (await hashPassword(password), false);
    if (!ok || !c.user) {
      await dir(env).loginFailed(email);
      await slow();
      return json({ error: 'wrong' }, 401);
    }
    await dir(env).loginOk(email);
    const cookie = await startSession(env, c.user.id);
    return json({ user: pub(c.user) }, 200, { 'Set-Cookie': cookie });
  }

  if (action === 'logout' && request.method === 'POST') {
    const token = readCookie(request);
    if (token) await dir(env).endSession(await sha256(token));
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
  }

  return json({ error: 'not_found' }, 404);
}

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (parts[1] === 'health') {
    return json({ ok: true, browser: !!env.HB_API_KEY, turn: !!(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN), accounts: true });
  }

  if (parts[1] === 'auth') return auth(request, env, parts);

  // كل اللي جاي محتاج حساب
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'auth' }, 401);

  // /api/me — بياناتي، وتعديل الاسم
  if (parts[1] === 'me' && parts.length === 2) {
    if (request.method === 'GET') return json({ user: pub(user) });
    if (request.method === 'POST') {
      const body = await readJson<Record<string, unknown>>(request);
      const name = cleanName(body?.name);
      if (!name) return json({ error: 'name' }, 400);
      const u = await dir(env).updateUser(user.id, name, body?.g === 'f' ? 'f' : 'm');
      return json({ user: u && pub(u) });
    }
  }

  // GET /api/rooms → أوضي والأوض اللي دخلتها (نفس اللستة على كل الأجهزة)
  if (parts[1] === 'rooms' && parts.length === 2 && request.method === 'GET') {
    return json({ rooms: await dir(env).myRooms(user.id) });
  }

  // POST /api/rooms { title } → أوضة جديدة صاحبها الحساب ده
  if (parts[1] === 'rooms' && parts.length === 2 && request.method === 'POST') {
    const body = await readJson<{ title?: string }>(request);
    const title = cleanName(body?.title) || 'أوضة ' + user.name;
    if ((await dir(env).ownedCount(user.id)) >= MAX_ROOMS_PER_USER) return json({ error: 'limit' }, 429);
    for (let i = 0; i < 5; i++) {
      const code = newRoomCode();
      const key = newRoomKey();
      if (await roomStub(env, code).init(code, key, user.id)) {
        await dir(env).addRoom(code, key, user.id, title);
        return json({ code, key, title }, 201);
      }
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
    const fwd = new Request(request);
    fwd.headers.set('X-Cinema-Uid', user.id);
    const res = await stub.fetch(fwd);
    if (res.status === 101) await dir(env).touchJoin(user.id, code);
    return res;
  }

  // يشيل الأوضة من لستتي (من غير ما يمسحها)
  if (action === 'leave' && request.method === 'POST') {
    await dir(env).leave(user.id, code);
    return json({ ok: true });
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
    const r = await stub.openBrowser(key, user.id, String(body?.preset ?? 'movie'), String(body?.region ?? 'EU'));
    if (r.ok) return json({ info: r.info, dropped: 'dropped' in r ? r.dropped : undefined });
    const status = r.error === 'key' ? 403 : r.error === 'no_hb' ? 501 : 502;
    return json({ error: r.error, upstream: 'status' in r ? r.status : undefined, detail: 'detail' in r ? r.detail : undefined }, status);
  }

  if (action === 'browser/close' && request.method === 'POST') {
    return (await stub.closeBrowser(key, user.id)) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  if (action === 'delete' && request.method === 'POST') {
    const r = await stub.destroy(key, user.id);
    return r === 'ok' ? json({ ok: true }) : json({ error: r }, 403);
  }

  if (action === 'browser/check' && request.method === 'POST') {
    return (await stub.checkBrowser(key)) ? json({ ok: true }) : json({ error: 'key' }, 403);
  }

  return json({ error: 'not_found' }, 404);
}
