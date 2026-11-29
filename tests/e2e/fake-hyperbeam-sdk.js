// نسخة وهمية من @hyperbeam/web بنفس الواجهة
export class SessionTerminatedError extends Error { constructor(m){ super(m); this.name='SessionTerminatedError'; } }
export default async function Hyperbeam(box, url, opts) {
  const w = window; w.__hb = w.__hb || { mounts: 0, navs: [], opts: null };
  w.__hb.mounts++; w.__hb.opts = { admin: opts.adminToken || null, smooth: opts.playoutDelay, dk: opts.delegateKeyboard };
  const el = document.createElement('div'); el.className = 'fake-hb'; el.textContent = url; el.dataset.url = url; box.appendChild(el);
  setTimeout(() => opts.onConnectionStateChange && opts.onConnectionStateChange({ state: 'playing' }), 50);
  w.__hbDisconnect = t => opts.onDisconnect && opts.onDisconnect({ type: t });
  return { rtt: 37, volume: opts.volume, playoutDelay: opts.playoutDelay, userId: 'u',
    destroy() { el.remove(); w.__hb.destroyed = (w.__hb.destroyed || 0) + 1; },
    tabs: { query: async () => [{ id: 1 }], update: async (id, p) => { w.__hb.navs.push(p.url); }, create: async p => { w.__hb.navs.push(p.url); } } };
}
export async function getRegionInfo() { return { region: 'EU' }; }
