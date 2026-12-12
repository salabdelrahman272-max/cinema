import { describe, expect, it } from 'vitest';
import { cleanIceServers } from '../../apps/server/src/turn';

describe('turn', () => {
  it('drops port 53 urls that browsers block, keeps the rest', () => {
    const out = cleanIceServers({
      urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53', 'turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
      username: 'u',
      credential: 'c'
    });
    expect(out).toEqual([
      { urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' }
    ]);
  });

  it('accepts a list, a single string url, and ignores junk', () => {
    expect(cleanIceServers([{ urls: 'turn:a.example:3478' }, null, { urls: ['turn:b.example:53'] }])).toEqual([{ urls: ['turn:a.example:3478'] }]);
    expect(cleanIceServers(undefined)).toEqual([]);
  });
});
