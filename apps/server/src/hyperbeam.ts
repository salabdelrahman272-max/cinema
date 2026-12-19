import type { BrowserPreset } from '@cinema/shared';
import type { Env } from './env';

/** إعدادات الجودة — مختارة حسب توصيات Hyperbeam للباندويدث */
export const PRESETS: Record<BrowserPreset, { width: number; height: number; fps: number; quality: { mode: 'smooth' | 'sharp' | 'blocky' } }> = {
  movie: { width: 1280, height: 720, fps: 30, quality: { mode: 'smooth' } },
  fhd: { width: 1920, height: 1080, fps: 30, quality: { mode: 'smooth' } },
  sports: { width: 1280, height: 720, fps: 60, quality: { mode: 'smooth' } },
  eco: { width: 1280, height: 720, fps: 24, quality: { mode: 'blocky' } },
  text: { width: 1280, height: 720, fps: 24, quality: { mode: 'sharp' } }
};

const base = (env: Env) => (env.HB_API_BASE || 'https://engine.hyperbeam.com').replace(/\/+$/, '');
const headers = (env: Env) => ({ Authorization: 'Bearer ' + env.HB_API_KEY, 'Content-Type': 'application/json' });

export type HbCreateResult =
  | { ok: true; sid: string; embedUrl: string; adminToken: string | null; dropped: string[] }
  | { ok: false; status: number; error: string };

export async function hbCreate(env: Env, tag: string, preset: BrowserPreset, region: string): Promise<HbCreateResult> {
  const body: Record<string, unknown> = {
    tag,
    region: ['EU', 'NA', 'AS'].includes(region) ? region : 'EU',
    ...PRESETS[preset],
    start_url: 'https://www.youtube.com',
    adblock: true,
    dark: true,
    search_engine: 'google',
    locale: { language: 'ar-EG,ar,en-US,en', country: 'EG' },
    // يقفل لوحده بعد 5 دقايق من غير ما حد يكون فاتحه، عشان الدقايق المجانية
    timeout: { offline: 300, warning: 60 }
  };
  if (env.HB_PROFILE_ID) body.profile = { load: env.HB_PROFILE_ID, save: env.HB_PROFILE_ID };

  let res = await post(env, body);
  const dropped: string[] = [];
  // لو Hyperbeam رفض (ميزة مقفولة على الحساب)، نشيل إعداد واحد بس كل مرة لحد ما نلاقي اللي مقفول،
  // عشان باقي الإعدادات تفضل زي ما هي
  if (!res.ok && res.status === 400) {
    const first = res;
    for (const f of HB_FIELDS) {
      const r2 = await post(env, without(body, [f]));
      if (r2.ok) {
        res = r2;
        dropped.push(f);
        break;
      }
      if (r2.status !== 400) break;
    }
    // لو أكتر من إعداد مقفول: نشيلهم واحد ورا التاني لحد ما يقبل
    if (!res.ok) {
      for (const f of HB_FIELDS) {
        dropped.push(f);
        const r2 = await post(env, without(body, dropped));
        if (r2.ok) {
          res = r2;
          break;
        }
        if (r2.status !== 400) break;
      }
    }
    console.warn('hyperbeam dropped', res.ok ? dropped.join(',') : 'none worked', '| first:', first.text);
    if (!res.ok) {
      res = first;
      dropped.length = 0;
    }
  }
  if (!res.ok) return { ok: false, status: res.status, error: res.text };
  const text = res.text;
  let d: { session_id?: string; embed_url?: string; admin_token?: string };
  try {
    d = JSON.parse(text);
  } catch {
    return { ok: false, status: 502, error: 'bad_json' };
  }
  if (!d.session_id || !d.embed_url || !/^https:\/\/[a-z0-9-]+\.hyperbeam\.com\//i.test(d.embed_url)) {
    return { ok: false, status: 502, error: 'bad_response' };
  }
  return { ok: true, sid: d.session_id, embedUrl: d.embed_url, adminToken: d.admin_token ?? null, dropped };
}

/** الإعدادات اللي ممكن نشيلها لو Hyperbeam قفل حاجة، بالترتيب من الأقل أهمية للجودة */
export const HB_FIELDS = ['locale', 'adblock', 'search_engine', 'dark', 'start_url', 'tag', 'profile', 'timeout', 'region', 'quality', 'fps', 'size'] as const;

export function without(body: Record<string, unknown>, drop: readonly string[]) {
  const b = { ...body };
  for (const f of drop) {
    if (f === 'size') {
      delete b.width;
      delete b.height;
    } else delete b[f];
  }
  return b;
}

/** طلب فتح متصفح؛ بيرجع نص الرد كله (أو أول 200 حرف لو غلط) */
async function post(env: Env, body: Record<string, unknown>): Promise<{ ok: boolean; status: number; text: string }> {
  try {
    const r = await fetch(base(env) + '/v0/vm', { method: 'POST', headers: headers(env), body: JSON.stringify(body) });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text: r.ok ? text : text.slice(0, 200) };
  } catch {
    return { ok: false, status: 0, text: 'network' };
  }
}

/** true = شغالة، false = خلصت، null = مش عارفين (نعتبرها شغالة) */
export async function hbAlive(env: Env, sid: string): Promise<boolean | null> {
  try {
    const r = await fetch(base(env) + '/v0/vm/' + encodeURIComponent(sid), { headers: headers(env) });
    if (r.status === 404) return false;
    if (!r.ok) return null;
    const d = (await r.json()) as { termination_date?: string | null };
    return !d.termination_date;
  } catch {
    return null;
  }
}

export async function hbEnd(env: Env, sid: string): Promise<void> {
  try {
    await fetch(base(env) + '/v0/vm/' + encodeURIComponent(sid), { method: 'DELETE', headers: headers(env) });
  } catch {
    /* هيقفل لوحده بالـ timeout */
  }
}
