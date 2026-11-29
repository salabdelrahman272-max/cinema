import { LIMITS, newId, type ChatMessage, type ClientMessage } from '@cinema/shared';
import { hhmm, store } from '../lib/core';

interface Deps {
  myUid: string;
  roomCode: string;
  send(m: ClientMessage): boolean;
  isOpen(): boolean;
  overlay: HTMLElement;
}

/**
 * الشات: الرسايل بتتحفظ على السيرفر، واللي ماوصلش بيفضل مستني ويتبعت أول ما الاتصال يرجع
 * (حتى لو عملت ريفريش). السيرفر بيشيل التكرار.
 */
export class Chat {
  private seen = new Set<string>();
  private pending: { id: string; text: string; at: number }[];
  private els = new Map<string, HTMLElement>();
  private unread = 0;
  private audio: AudioContext | null = null;
  private pendKey: string;

  constructor(private list: HTMLElement, private d: Deps) {
    this.pendKey = 'cinema.pending.' + d.roomCode;
    this.pending = store.get(this.pendKey, []);
    document.addEventListener('visibilitychange', this.onVis);
  }

  dispose() {
    document.removeEventListener('visibilitychange', this.onVis);
  }

  private onVis = () => {
    if (!document.hidden) {
      this.unread = 0;
      document.title = 'سينما تعلوب وأرنوبة';
    }
  };

  /** أول ما ندخل: التاريخ من السيرفر + اللي لسه مستني */
  load(history: ChatMessage[]) {
    for (const m of history) this.add(m, false);
    for (const p of this.pending) {
      if (this.seen.has(p.id)) continue;
      this.renderPending(p);
    }
    this.flush();
    this.scroll(true);
  }

  flush() {
    if (!this.d.isOpen()) return;
    for (const p of this.pending) this.d.send({ t: 'chat', id: p.id, text: p.text });
  }

  submit(raw: string) {
    const text = raw.trim().slice(0, LIMITS.chat);
    if (!text) return;
    const p = { id: newId(), text, at: Date.now() };
    this.pending.push(p);
    store.set(this.pendKey, this.pending);
    this.renderPending(p);
    this.d.send({ t: 'chat', id: p.id, text });
    this.scroll(true);
  }

  receive(m: ChatMessage) {
    const mine = m.uid === this.d.myUid;
    const wasPending = this.pending.some(p => p.id === m.id);
    if (wasPending) {
      this.pending = this.pending.filter(p => p.id !== m.id);
      store.set(this.pendKey, this.pending);
    }
    this.add(m, !mine);
    if (!mine) this.notify();
  }

  system(text: string) {
    const d = document.createElement('div');
    d.className = 'msg-sys';
    d.textContent = text;
    this.append(d);
  }

  private add(m: ChatMessage, overlay: boolean) {
    if (this.seen.has(m.id)) {
      const el = this.els.get(m.id);
      if (el) {
        el.classList.remove('pending');
        const s = el.querySelector('.st');
        if (s) s.textContent = '✓';
      }
      return;
    }
    this.seen.add(m.id);
    const mine = m.uid === this.d.myUid;
    const el = this.bubble(m.text, m.at, mine, mine ? '✓' : '');
    this.els.set(m.id, el);
    this.append(el);
    if (overlay) this.toOverlay(m.name, m.text);
  }

  private renderPending(p: { id: string; text: string; at: number }) {
    if (this.els.has(p.id)) return;
    this.seen.add(p.id);
    const el = this.bubble(p.text, p.at, true, '…');
    el.classList.add('pending');
    this.els.set(p.id, el);
    this.append(el);
  }

  private bubble(text: string, at: number, mine: boolean, status: string) {
    const d = document.createElement('div');
    d.className = 'msg ' + (mine ? 'me' : 'them');
    const body = document.createElement('div');
    body.className = 'body';
    body.textContent = text;
    const meta = document.createElement('div');
    meta.className = 'meta';
    const time = document.createElement('time');
    time.textContent = hhmm(at);
    meta.appendChild(time);
    if (mine) {
      const st = document.createElement('span');
      st.className = 'st';
      st.textContent = status;
      meta.appendChild(st);
    }
    d.append(body, meta);
    return d;
  }

  private append(el: HTMLElement) {
    const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 90;
    this.list.appendChild(el);
    while (this.list.children.length > 400) this.list.firstElementChild?.remove();
    if (atBottom) this.scroll(false);
  }

  private scroll(force: boolean) {
    void force;
    this.list.scrollTop = this.list.scrollHeight;
  }

  private toOverlay(name: string, text: string) {
    if (!document.fullscreenElement) return;
    const o = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = name + ': ';
    o.append(b, document.createTextNode(text));
    this.d.overlay.appendChild(o);
    while (this.d.overlay.children.length > 5) this.d.overlay.firstElementChild?.remove();
    setTimeout(() => o.remove(), 9500);
  }

  private notify() {
    if (document.hidden) {
      this.unread++;
      document.title = `(${this.unread}) سينما تعلوب وأرنوبة`;
    }
    if (!document.hidden && !document.fullscreenElement) return;
    try {
      this.audio ??= new AudioContext();
      const ac = this.audio;
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.06, ac.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + 0.25);
      o.connect(g).connect(ac.destination);
      o.start();
      o.stop(ac.currentTime + 0.26);
    } catch {
      /* */
    }
  }
}
