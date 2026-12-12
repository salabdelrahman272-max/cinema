import type { Env } from './env';

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const STUN: IceServer[] = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

/** المتصفحات بتقفل بورت 53، فلو سبناه الاتصال بيستنى على الفاضي */
export function cleanIceServers(x: unknown): IceServer[] {
  const list = (Array.isArray(x) ? x : x ? [x] : []) as IceServer[];
  const out: IceServer[] = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]).filter(u => typeof u === 'string' && !/:53(\?|$)/.test(u));
    if (urls.length) out.push({ ...s, urls });
  }
  return out;
}

/** بيرجّع سيرفرات ICE: STUN دايماً، وTURN بتاع Cloudflare لو متظبط */
export async function iceServers(env: Env): Promise<{ iceServers: IceServer[]; relay: boolean }> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return { iceServers: STUN, relay: false };
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.TURN_KEY_API_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 })
    });
    if (!r.ok) return { iceServers: STUN, relay: false };
    const d = (await r.json()) as { iceServers?: unknown };
    const list = cleanIceServers(d.iceServers);
    return list.length ? { iceServers: [...STUN, ...list], relay: true } : { iceServers: STUN, relay: false };
  } catch {
    return { iceServers: STUN, relay: false };
  }
}
