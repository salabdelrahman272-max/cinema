import type { Env } from './env';

interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const STUN: IceServer[] = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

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
    const d = (await r.json()) as { iceServers?: IceServer | IceServer[] };
    const list = Array.isArray(d.iceServers) ? d.iceServers : d.iceServers ? [d.iceServers] : [];
    return list.length ? { iceServers: [...STUN, ...list], relay: true } : { iceServers: STUN, relay: false };
  } catch {
    return { iceServers: STUN, relay: false };
  }
}
