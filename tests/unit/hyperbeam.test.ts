import { describe, it, expect, vi, afterEach } from 'vitest';
import { hbCreate, without } from '../../apps/server/src/hyperbeam';

const env = { HB_API_KEY: 'k' } as never;
afterEach(() => vi.unstubAllGlobals());

describe('hyperbeam fallback', () => {
  it('drops only the one restricted setting', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      bodies.push(b);
      if ('adblock' in b) return new Response('{"message":"A feature you are trying to use is restricted"}', { status: 400 });
      return new Response(JSON.stringify({ session_id: 's', embed_url: 'https://x.hyperbeam.com/a' }), { status: 200 });
    });
    const r = await hbCreate(env, 't', 'movie', 'EU');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.dropped).toEqual(['adblock']);
    const last = bodies[bodies.length - 1];
    expect(last.locale).toBeDefined();
    expect(last.width).toBe(1280);
    expect(last.region).toBe('EU');
  });
  it('drops several when more than one is restricted', async () => {
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      if ('adblock' in b || 'region' in b) return new Response('restricted', { status: 400 });
      return new Response(JSON.stringify({ session_id: 's', embed_url: 'https://x.hyperbeam.com/a' }), { status: 200 });
    });
    const r = await hbCreate(env, 't', 'movie', 'EU');
    expect(r.ok && r.dropped.includes('adblock') && r.dropped.includes('region')).toBe(true);
  });
  it('size removes width and height together', () => {
    expect(without({ width: 1, height: 2, fps: 3 }, ['size'])).toEqual({ fps: 3 });
  });
});
