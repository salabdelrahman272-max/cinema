import {
  BROWSER_PRESETS,
  BROWSER_REGIONS,
  PROTOCOL_VERSION,
  REACTIONS,
  cleanName,
  isHttpUrl,
  youtubeId,
  type BrowserInfo,
  type ClientMessage,
  type Focus,
  type MediaSource,
  type Member,
  type Playback,
  type ServerMessage
} from '@cinema/shared';
import { $, Disposer, api, gx, keepAwake, on, prefs, rooms, savePrefs, toast, wsUrl } from '../lib/core';
import { Clock } from '../net/Clock';
import { RoomSocket, type SocketState } from '../net/RoomSocket';
import { SyncEngine } from '../sync/SyncEngine';
import type { Player, PlayerEvents } from '../players/types';
import { YouTubePlayer } from '../players/YouTubePlayer';
import { HtmlPlayer } from '../players/HtmlPlayer';
import { ScreenShare, SHARE_QUALITY, type ShareQuality } from '../features/ScreenShare';
import { SharedBrowser, loadHyperbeam, toBrowserUrl } from '../features/SharedBrowser';
import { Chat } from '../features/Chat';

type View = 'idle' | 'media' | 'browser' | 'share';

const STATE_TEXT: Record<SocketState, string> = {
  connecting: 'بنوصل…',
  open: 'متصلين',
  reconnecting: 'النت بيقطع… بنرجّع الاتصال',
  offline: 'مفيش نت عندك',
  replaced: 'الأوضة مفتوحة في تاب تاني',
  invalid: 'اللينك ده مش صالح',
  outdated: 'فيه تحديث جديد',
  deleted: 'الأوضة اتمسحت'
};

const PRESET_LABEL: Record<string, string> = {
  movie: 'أفلام ومسلسلات — 720p سلس (الأنسب)',
  fhd: 'عالي — 1080p (محتاج نت قوي جداً)',
  sports: 'ماتشات — 720p بـ 60 فريم',
  eco: 'نت ضعيف — من غير تقطيع',
  text: 'قراية وتصفح — كلام حاد'
};
const REGION_LABEL: Record<string, string> = { auto: 'تلقائي — الأقرب ليكم', EU: 'أوروبا', AS: 'آسيا', NA: 'أمريكا' };
const SHARE_LABEL: Record<ShareQuality, string> = {
  eco: 'توفير نت — 480p',
  hd: 'سلس — 720p (الأنسب)',
  smooth: 'ماتشات — 720p بـ 60 فريم',
  fhd: 'عالي — 1080p'
};

export class RoomView {
  private dis = new Disposer();
  private clock = new Clock();
  private sock: RoomSocket;
  private sync: SyncEngine;
  private share: ScreenShare;
  private browser: SharedBrowser;
  private chat: Chat;
  private player: Player | null = null;
  private mediaKey = '';

  private me: string;
  private members: Member[] = [];
  private online = new Set<string>();
  private media: MediaSource | null = null;
  private pb: Playback | null = null;
  private binfo: BrowserInfo | null = null;
  private sharer: string | null = null;
  private view: View = 'idle';
  private ice: { at: number; cfg: RTCConfiguration } | null = null;
  private lastTyping = 0;
  private typingTimer: ReturnType<typeof setTimeout> | null = null;
  private firstWelcome = true;
  private tapAction: (() => void) | null = null;

  constructor(private root: HTMLElement, private code: string, private key: string) {
    this.me = prefs.uid;
    rooms.touch(code, key);
    root.innerHTML = this.html();

    this.sync = new SyncEngine({
      myUid: this.me,
      send: m => this.sendSync(m),
      serverNow: () => this.clock.now(),
      onWaiting: t => this.wait(t),
      onBlocked: () => this.needTap('دوس هنا عشان الفيديو يشتغل معاكم', () => this.sync.resume())
    });

    this.share = new ScreenShare({
      send: m => this.sock.send(m),
      ice: () => this.iceConfig(),
      quality: () => prefs.shareQ,
      onRemoteStream: s => this.onRemoteStream(s),
      onLocalEnded: () => this.stopMyShare(),
      onState: s => {
        if (this.view === 'share' && this.sharer !== this.me) this.wait(s === 'connected' ? null : s === 'failed' || s === 'disconnected' ? 'الشير بيقطع… بنرجّعه' : null);
      }
    });

    this.browser = new SharedBrowser($('#browserHost', root), {
      volume: () => prefs.volume,
      smooth: () => prefs.smooth,
      onState: s => {
        if (s === 'loading') this.wait('بنفتح المتصفح…');
        else if (s === 'playing') this.wait(null);
        else if (s === 'reconnecting') this.wait('بنظبط الاتصال بالمتصفح…');
        else if (s === 'failed') this.wait('الاتصال بالمتصفح وقع… بنحاول');
      },
      onGone: r => this.onBrowserGone(r),
      onCloseWarning: () => toast('المتصفح هيقفل قريب لو محدش استخدمه.', 6000)
    });

    this.chat = new Chat($('#list', root), {
      myUid: this.me,
      roomCode: code,
      send: m => this.sock.send(m),
      isOpen: () => this.sock.isOpen,
      overlay: $('#ovList', root)
    });

    this.sock = new RoomSocket({
      url: wsUrl(`/api/rooms/${code}/ws?k=${encodeURIComponent(key)}`),
      hello: (): ClientMessage => ({ t: 'hello', uid: this.me, name: prefs.name, g: prefs.g, v: PROTOCOL_VERSION }),
      onMessage: m => this.onMessage(m),
      onState: s => this.onSocketState(s),
      checkInvalid: async () => {
        const r = await api(`/api/rooms/${code}/check?k=${encodeURIComponent(key)}`, { timeout: 8000 });
        return r.status === 403 || r.status === 400;
      }
    });

    this.wire();
    this.setView('idle');
    this.sock.start();
    this.dis.interval(() => this.timeSync(), 20000);
    this.dis.interval(() => this.updateLatency(), 2000);
  }

  dispose() {
    this.sock.stop();
    this.sync.dispose();
    this.share.dispose();
    this.browser.unmount();
    this.unloadPlayer();
    this.chat.dispose();
    this.dis.dispose();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }

  /* ======================= القالب ======================= */

  private html() {
    const rx = REACTIONS.map(e => `<button class="rx" type="button" data-e="${e}" aria-label="ريأكشن">${e}</button>`).join('');
    const opt = (list: readonly string[], labels: Record<string, string>, cur: string) =>
      list.map(v => `<option value="${v}" ${v === cur ? 'selected' : ''}>${labels[v]}</option>`).join('');
    return `
<div class="room">
  <header class="top">
    <a class="brand" href="#/" aria-label="الرئيسية"><svg aria-hidden="true"><use href="#bunny"/></svg><b>سينما تعلوب وأرنوبة</b></a>
    <div class="people" id="people"></div>
    <span class="pill st-wait" id="st"><span class="dot"></span><span id="stTxt">بنوصل…</span><span class="lat" id="lat"></span></span>
    <button class="btn sm" type="button" id="invite">ابعت لينك الدعوة</button>
    <button class="btn sm ghost icon" type="button" id="setBtn" aria-label="الإعدادات">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>
    </button>
  </header>

  <div class="main">
    <section class="left">
      <div class="tools">
        <button class="btn hero" type="button" id="hbBtn">افتح المتصفح المشترك</button>
        <form class="src" id="srcForm" autocomplete="off">
          <input class="in" id="urlIn" dir="auto" enterkeyhint="go">
          <button class="btn" type="submit" id="goBtn">شغّل</button>
        </form>
        <button class="btn" type="button" id="shareBtn">شير تاب / شاشة</button>
      </div>

      <div class="theater" id="theater">
        <div class="stage" id="stage" data-view="idle">
          <div class="layer idle-layer"><div>
            <svg aria-hidden="true"><use href="#bunny"/></svg>
            <b>الشاشة جاهزة</b>
            <span>افتحوا المتصفح المشترك وتفرجوا على أي موقع، أو حطوا لينك يوتيوب.</span>
          </div></div>
          <div class="layer" id="playerHost"></div>
          <div class="layer" id="browserHost"></div>
          <video class="layer" id="shareVideo" playsinline autoplay></video>
          <span class="badge" id="badge"></span>
          <div class="wait" id="wait" hidden></div>
          <button class="tap" id="tap" type="button" hidden></button>
          <div class="fx" id="fx" aria-hidden="true"></div>
          <div class="ov" id="ov">
            <div id="ovList"></div>
            <form id="ovForm" autocomplete="off"><input class="in" id="ovIn" maxlength="2000" placeholder="اكتب…"></form>
          </div>
        </div>
        <div class="bar">
          <div class="rxs">${rx}</div>
          <label class="vol"><span>الصوت</span><input type="range" id="vol" min="0" max="100" aria-label="الصوت"></label>
          <button class="btn sm only-browser" type="button" id="smoothBtn"></button>
          <button class="btn sm" type="button" id="switchBtn" hidden></button>
          <button class="btn sm only-share-me" type="button" id="stopShareBtn">وقّف الشير</button>
          <button class="btn sm only-browser" type="button" id="closeBrowserBtn">اقفل المتصفح</button>
          <button class="btn sm" type="button" id="fsBtn">شاشة كاملة</button>
        </div>
      </div>
      <p class="tips" id="tips"></p>
    </section>

    <aside class="chat">
      <div class="chead">
        <span class="av" id="pAv">؟</span>
        <div><b id="pName">مستنيين حد يدخل</b><small id="typing"></small></div>
      </div>
      <div class="list" id="list" aria-live="polite"></div>
      <form class="cform" id="chatForm" autocomplete="off">
        <input class="in" id="chatIn" maxlength="2000" placeholder="اكتب رسالة…" enterkeyhint="send">
        <button class="btn pri" type="submit">ابعت</button>
      </form>
    </aside>
  </div>

  <dialog id="settings">
    <form method="dialog" id="setForm">
      <h2>الإعدادات</h2>
      <label class="l" for="sName">اسمك</label>
      <input class="in" id="sName" maxlength="24" required>
      <span class="l">أنا</span>
      <div class="seg"><input type="radio" name="sg" id="sgm" value="m"><label for="sgm">ولد</label><input type="radio" name="sg" id="sgf" value="f"><label for="sgf">بنت</label></div>
      <label class="l" for="sPreset">جودة المتصفح المشترك</label>
      <select class="in" id="sPreset">${opt(BROWSER_PRESETS, PRESET_LABEL, prefs.preset)}</select>
      <label class="l" for="sRegion">مكان سيرفر المتصفح</label>
      <select class="in" id="sRegion">${opt(BROWSER_REGIONS, REGION_LABEL, prefs.region)}</select>
      <p class="tips">الجودة والمكان بيتطبقوا أول ما تفتحوا متصفح جديد.</p>
      <label class="l" for="sShare">جودة الشير</label>
      <select class="in" id="sShare">${opt(Object.keys(SHARE_QUALITY), SHARE_LABEL, prefs.shareQ)}</select>
      <div class="row end"><button class="btn" value="cancel" formnovalidate>إلغاء</button><button class="btn pri" value="save">حفظ</button></div>
      <div class="danger">
        <p class="tips">المسح نهائي: الشات وكل حاجة في الأوضة بتتمسح من السيرفر، واللينك بيبطل يفتح لأي حد.</p>
        <button class="btn bad wide" type="button" id="delRoom">امسح الأوضة نهائياً</button>
      </div>
    </form>
  </dialog>

  <div class="blocker" id="blocker" hidden><div><p id="blockerTxt"></p><a class="btn pri" href="#/">الرئيسية</a></div></div>
</div>`;
  }

  /* ======================= الأحداث ======================= */

  private wire() {
    const r = this.root;
    const d = this.dis;

    on($('#hbBtn', r), 'click', () => this.openBrowser(), d);
    on($('#srcForm', r), 'submit', e => {
      e.preventDefault();
      const i = $<HTMLInputElement>('#urlIn', r);
      const v = i.value.trim();
      if (!v) return;
      if (this.submitLink(v)) i.value = '';
    }, d);
    on($('#shareBtn', r), 'click', () => (this.share.sharing ? this.stopMyShare() : this.startShare()), d);
    on($('#stopShareBtn', r), 'click', () => this.stopMyShare(), d);
    on($('#closeBrowserBtn', r), 'click', () => this.closeBrowser(), d);
    on($('#switchBtn', r), 'click', () => {
      const target: Exclude<Focus, 'share'> = this.view === 'browser' ? 'media' : 'browser';
      this.sock.send({ t: 'focus', f: target });
      this.setView(target);
    }, d);
    on($('#smoothBtn', r), 'click', () => {
      prefs.smooth = !prefs.smooth;
      savePrefs();
      this.browser.setSmooth(prefs.smooth);
      this.refreshBar();
      toast(prefs.smooth ? 'وضع الأفلام: صورة أنعم ومن غير تقطيع' : 'وضع التصفح: الماوس أسرع');
    }, d);

    const vol = $<HTMLInputElement>('#vol', r);
    vol.value = String(Math.round(prefs.volume * 100));
    on(vol, 'input', () => {
      prefs.volume = +vol.value / 100;
      savePrefs();
      this.player?.setVolume(prefs.volume);
      this.browser.setVolume(prefs.volume);
      const sv = $<HTMLVideoElement>('#shareVideo', r);
      sv.volume = prefs.volume;
      sv.muted = this.sharer === this.me || prefs.volume === 0;
    }, d);

    on($('#tap', r), 'click', () => {
      $('#tap', r).hidden = true;
      const a = this.tapAction;
      this.tapAction = null;
      a?.();
    }, d);

    on($('#fsBtn', r), 'click', async () => {
      const t = $('#theater', r) as HTMLElement & { webkitRequestFullscreen?: () => void };
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else if (t.requestFullscreen) await t.requestFullscreen();
        else if (t.webkitRequestFullscreen) t.webkitRequestFullscreen();
        else toast('الشاشة الكاملة مش مدعومة هنا');
      } catch {
        toast('الشاشة الكاملة مش مدعومة هنا');
      }
    }, d);
    on(document, 'fullscreenchange', () => {
      $('#fsBtn', r).textContent = document.fullscreenElement ? 'اخرج من الشاشة الكاملة' : 'شاشة كاملة';
    }, d);

    r.querySelectorAll<HTMLButtonElement>('.rx').forEach(b =>
      on(b, 'click', () => {
        const e = b.dataset.e as (typeof REACTIONS)[number];
        this.float(e);
        this.sock.send({ t: 'rx', e });
      }, d)
    );

    const sendChat = (input: HTMLInputElement) => {
      this.chat.submit(input.value);
      input.value = '';
    };
    on($('#chatForm', r), 'submit', e => {
      e.preventDefault();
      sendChat($('#chatIn', r));
    }, d);
    on($('#ovForm', r), 'submit', e => {
      e.preventDefault();
      sendChat($('#ovIn', r));
    }, d);
    const typing = () => {
      if (Date.now() - this.lastTyping > 1500) {
        this.lastTyping = Date.now();
        this.sock.send({ t: 'typing' });
      }
    };
    on($('#chatIn', r), 'input', typing, d);
    on($('#ovIn', r), 'input', typing, d);

    on($('#invite', r), 'click', () => this.invite(), d);
    on($('#setBtn', r), 'click', () => this.openSettings(), d);
    on($('#settings', r), 'close', () => this.saveSettings(), d);
    on($('#delRoom', r), 'click', () => void this.deleteRoom(), d);

    on(document, 'visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      keepAwake();
      if (this.view === 'media' && this.sync.leader === 'them') this.sock.send({ t: 'need' });
    }, d);
  }

  /* ======================= الشبكة ======================= */

  private onSocketState(s: SocketState) {
    const pill = $('#st', this.root);
    pill.className = 'pill ' + (s === 'open' ? 'st-ok' : s === 'connecting' || s === 'reconnecting' ? 'st-wait' : 'st-bad');
    $('#stTxt', this.root).textContent = STATE_TEXT[s];
    if (s !== 'open') $('#lat', this.root).textContent = '';
    if (s === 'replaced' || s === 'invalid' || s === 'outdated' || s === 'deleted') {
      const txt =
        s === 'replaced'
          ? 'الأوضة دي مفتوحة في تاب أو جهاز تاني باسمك. اقفل التاني أو ارجع للرئيسية.'
          : s === 'invalid'
            ? 'لينك الأوضة ده مش صالح أو الأوضة اتمسحت.'
            : s === 'deleted'
              ? 'الأوضة دي اتمسحت نهائياً بكل الشات اللي فيها.'
              : 'نزلت نسخة جديدة من الموقع. اعمل ريفريش للصفحة.';
      if (s === 'invalid' || s === 'deleted') this.forgetLocal();
      if (s === 'deleted') $<HTMLDialogElement>('#settings', this.root).close('cancel');
      $('#blockerTxt', this.root).textContent = txt;
      $('#blocker', this.root).hidden = false;
    }
  }

  private timeSync() {
    if (this.sock.isOpen) this.sock.send({ t: 'time', c: Date.now() });
  }

  private updateLatency() {
    if (!this.sock.isOpen) return;
    const parts = [this.clock.rtt ? this.clock.rtt + 'ms' : ''];
    const b = this.view === 'browser' ? this.browser.rtt : null;
    $('#lat', this.root).textContent = parts.filter(Boolean).join(' · ');
    $('#badge', this.root).textContent =
      this.view === 'browser' ? (b ? `المتصفح · ${Math.round(b)}ms` : 'المتصفح المشترك') : this.view === 'share' && this.sharer === this.me ? 'انت بتشيّر' : '';
  }

  private sendSync(m: ClientMessage) {
    if (m.t === 'pb') this.pb = { p: m.p, ct: m.ct, at: m.at, by: this.me, rev: this.pb?.rev ?? 0 };
    this.sock.send(m);
  }

  private onMessage(m: ServerMessage) {
    switch (m.t) {
      case 'welcome': {
        this.clock.reset();
        this.clock.sample(Date.now(), m.now); // تقريب أولي لحد ما العينات توصل
        [0, 150, 350, 700, 1200].forEach(ms => setTimeout(() => this.timeSync(), ms));
        this.setMembers(m.members, !this.firstWelcome);
        if (this.firstWelcome) this.chat.load(m.chat);
        else {
          for (const c of m.chat) this.chat.receive(c);
          this.chat.flush();
        }
        this.firstWelcome = false;
        this.media = m.media;
        this.pb = m.pb;
        this.binfo = m.browser;
        if (this.share.sharing) {
          // رجعنا بعد ما النت قطع واحنا بنشيّر
          this.sharer = this.me;
          this.sock.send({ t: 'share', on: true });
          this.setView('share');
        } else {
          this.sharer = m.sharer;
          this.setView((m.focus ?? this.fallback()) as View);
          if (this.view === 'media' && this.player?.ready && m.pb) this.sync.onRemotePlayback(m.pb, false);
        }
        return;
      }
      case 'time':
        this.clock.sample(m.c, m.s);
        return;
      case 'presence':
        this.setMembers(m.members, true);
        return;
      case 'chat':
        this.chat.receive(m.m);
        if (m.m.uid !== this.me) this.hideTyping();
        return;
      case 'typing':
        this.showTyping(m.uid);
        return;
      case 'rx':
        this.float(m.e);
        return;
      case 'media':
        this.media = m.src;
        this.pb = m.pb;
        if (m.src) this.chat.system(`${this.nameOf(m.by)} ${gx(this.gOf(m.by), 'شغّل', 'شغّلت')} ${m.src.kind === 'yt' ? 'فيديو يوتيوب' : 'فيديو'}`);
        this.setView(m.src ? 'media' : this.fallback());
        return;
      case 'pb':
        this.pb = m.pb;
        if (this.view === 'media') this.sync.onRemotePlayback(m.pb, m.hb);
        return;
      case 'buf':
        if (this.view === 'media') this.sync.onRemoteBuffer(m.on);
        return;
      case 'need':
        if (this.view === 'media') this.sync.onNeed();
        return;
      case 'share':
        if (m.on) {
          if (this.share.sharing && m.uid !== this.me) {
            this.share.stopSharing(true);
            toast(`${this.nameOf(m.uid)} ${gx(this.gOf(m.uid), 'بدأ', 'بدأت')} شير، فالشير بتاعك وقف`);
          }
          this.sharer = m.uid;
          this.setView('share');
        } else if (this.sharer === m.uid) {
          this.sharer = null;
          if (this.view === 'share') this.setView(this.fallback());
        }
        return;
      case 'rtc':
        this.share.onSignal(m.from, m.d);
        return;
      case 'browser':
        this.binfo = m.info;
        if (m.info) {
          if (m.by && m.by !== this.me) this.chat.system(`${this.nameOf(m.by)} ${gx(this.gOf(m.by), 'فتح', 'فتحت')} المتصفح المشترك`);
          this.setView('browser');
        } else {
          if (m.by && m.by !== this.me) this.chat.system(`${this.nameOf(m.by)} ${gx(this.gOf(m.by), 'قفل', 'قفلت')} المتصفح`);
          if (this.view === 'browser') this.setView(this.fallback());
        }
        return;
      case 'nav':
        if (this.view === 'browser') this.browser.navigate(m.url);
        return;
      case 'focus':
        if (this.share.sharing && m.f !== 'share') this.stopMyShare();
        this.setView((m.f ?? this.fallback()) as View);
        return;
      case 'deleted':
        if (m.by !== this.me) toast('الطرف التاني مسح الأوضة');
        return;
      case 'error':
        if (m.code === 'version') this.onSocketState('outdated');
        return;
    }
  }

  private setMembers(list: Member[], announce: boolean) {
    const before = this.online;
    this.members = list;
    this.online = new Set(list.filter(x => x.online).map(x => x.uid));
    if (announce) {
      for (const u of this.online) if (!before.has(u) && u !== this.me) this.chat.system(`${this.nameOf(u)} ${gx(this.gOf(u), 'دخل', 'دخلت')}`);
      for (const u of before) if (!this.online.has(u) && u !== this.me) this.chat.system(`${this.nameOf(u)} ${gx(this.gOf(u), 'خرج', 'خرجت')}`);
    }
    const partner = list.find(x => x.uid !== this.me && x.online) ?? list.find(x => x.uid !== this.me);
    $('#pName', this.root).textContent = partner ? partner.name : 'مستنيين حد يدخل';
    const av = $('#pAv', this.root);
    av.textContent = partner ? partner.name.slice(0, 1) : '؟';
    av.classList.toggle('on', !!partner?.online);
    this.sync.partnerName = partner?.name ?? '';
    const people = $('#people', this.root);
    people.textContent = '';
    for (const x of list.filter(x => x.online)) {
      const s = document.createElement('span');
      s.className = 'person' + (x.uid === this.me ? ' me' : '');
      s.textContent = x.uid === this.me ? 'انت' : x.name;
      people.appendChild(s);
    }
  }

  private nameOf(uid: string) {
    return this.members.find(x => x.uid === uid)?.name ?? 'حد';
  }
  private gOf(uid: string) {
    return this.members.find(x => x.uid === uid)?.g;
  }

  /* ======================= العرض ======================= */

  private fallback(): View {
    return this.binfo ? 'browser' : this.media ? 'media' : 'idle';
  }

  private setView(v: View) {
    if (v === 'browser' && !this.binfo) v = this.fallback();
    if (v === 'media' && !this.media) v = this.fallback();
    if (v === 'share' && !this.sharer) v = this.fallback();
    if (v === 'browser' && !this.binfo) v = this.media ? 'media' : 'idle';
    this.view = v;
    $('#stage', this.root).dataset.view = v;

    if (v !== 'media') this.unloadPlayer();
    if (v !== 'browser') this.browser.unmount();
    if (v !== 'share') {
      if (this.share.sharing) {
        this.share.stopSharing(true);
        this.sock.send({ t: 'share', on: false });
      }
      this.share.unwatch();
      $<HTMLVideoElement>('#shareVideo', this.root).srcObject = null;
    }
    if (v === 'idle' || v === 'browser') this.wait(null);
    $('#tap', this.root).hidden = true;

    if (v === 'media') this.ensurePlayer();
    if (v === 'browser' && this.binfo) this.browser.mount(this.binfo);
    if (v === 'share' && this.sharer) {
      const sv = $<HTMLVideoElement>('#shareVideo', this.root);
      if (this.sharer === this.me) {
        sv.srcObject = this.share.localStream;
        sv.muted = true;
        sv.play().catch(() => {});
        this.wait(null);
      } else {
        this.wait(`بنوصّل شير ${this.nameOf(this.sharer)}…`);
        this.share.watch(this.sharer);
      }
    }
    this.refreshBar();
  }

  private refreshBar() {
    const r = this.root;
    const v = this.view;
    r.classList.toggle('v-browser', v === 'browser');
    r.classList.toggle('v-share-me', v === 'share' && this.sharer === this.me);
    $('#smoothBtn', r).textContent = prefs.smooth ? 'وضع الأفلام' : 'وضع التصفح';
    const sw = $<HTMLButtonElement>('#switchBtn', r);
    sw.hidden = !((v === 'browser' && this.media) || (v === 'media' && this.binfo));
    sw.textContent = v === 'browser' ? 'ارجع للفيديو' : 'ارجع للمتصفح';
    $('#hbBtn', r).textContent = this.binfo ? (v === 'browser' ? 'المتصفح المشترك مفتوح' : 'ارجع للمتصفح المشترك') : 'افتح المتصفح المشترك';
    $('#shareBtn', r).textContent = this.share.sharing ? 'وقّف الشير' : 'شير تاب / شاشة';
    const url = $<HTMLInputElement>('#urlIn', r);
    url.placeholder = v === 'browser' ? 'اكتب لينك أو كلمة بحث وهتفتح جوه المتصفح المشترك' : 'لينك يوتيوب أو لينك فيديو مباشر (mp4 / m3u8)';
    $('#goBtn', r).textContent = v === 'browser' ? 'افتح' : 'شغّل';
    $('#tips', r).textContent =
      v === 'browser'
        ? 'انتو الاتنين بتتحكموا في نفس المتصفح. لو الصورة بتقطع، جرّب «وضع الأفلام» أو جودة «نت ضعيف» من الإعدادات.'
        : 'الشير: اختار «تاب Chrome» وعلّم على «مشاركة صوت التاب». مواقع زي نتفليكس وشاهد بتطلع سودا في الشير، افتحوها في المتصفح المشترك.';
  }

  private wait(text: string | null) {
    const w = $('#wait', this.root);
    w.hidden = !text;
    if (text) w.textContent = text;
  }

  private needTap(text: string, action: () => void) {
    const t = $('#tap', this.root);
    t.textContent = text;
    t.hidden = false;
    this.tapAction = action;
  }

  /* ======================= الفيديو المتزامن ======================= */

  private submitLink(v: string): boolean {
    if (this.view === 'browser') {
      const url = toBrowserUrl(v);
      if (!url) return false;
      this.browser.navigate(url).then(ok => {
        if (!ok) {
          if (this.online.size > 1) this.sock.send({ t: 'nav', url });
          else toast('اكتب اللينك في شريط العنوان جوه المتصفح نفسه');
        }
      });
      return true;
    }
    const id = youtubeId(v);
    let src: MediaSource | null = null;
    if (id) src = { kind: 'yt', id };
    else if (isHttpUrl(v)) src = { kind: 'url', url: v };
    else if (isHttpUrl('https://' + v)) src = { kind: 'url', url: 'https://' + v };
    if (!src) {
      toast('حط لينك يوتيوب أو لينك فيديو مباشر');
      return false;
    }
    this.media = src;
    this.pb = { p: false, ct: 0, at: this.clock.now(), by: this.me, rev: this.pb?.rev ?? 0 };
    this.sock.send({ t: 'media', src });
    this.mediaKey = '';
    this.setView('media');
    return true;
  }

  private ensurePlayer() {
    if (!this.media) return;
    const key = JSON.stringify(this.media);
    if (this.player && this.mediaKey === key) return;
    this.unloadPlayer();
    this.mediaKey = key;
    const host = $('#playerHost', this.root);
    const ev: PlayerEvents = {
      ready: () => this.sync.onReady(),
      play: () => {
        keepAwake();
        this.sync.onLocal('play');
      },
      pause: () => this.sync.onLocal('pause'),
      seek: () => this.sync.onLocal('seek'),
      bufferStart: () => this.sync.onBufferStart(),
      bufferEnd: () => {
        this.sync.onBufferEnd();
        $('#tap', this.root).hidden = true;
      },
      blocked: () => this.needTap('دوس هنا عشان الفيديو يشتغل معاكم', () => this.sync.resume()),
      error: msg => toast(msg, 7000)
    };
    this.player =
      this.media.kind === 'yt' ? new YouTubePlayer(host, this.media.id, ev, prefs.volume) : new HtmlPlayer(host, this.media.url, ev, prefs.volume);
    this.sync.attach(this.player, this.pb);
  }

  private unloadPlayer() {
    if (!this.player) return;
    this.sync.detach();
    this.player.destroy();
    this.player = null;
    this.mediaKey = '';
    $('#playerHost', this.root).textContent = '';
  }

  /* ======================= المتصفح المشترك ======================= */

  private async openBrowser() {
    if (this.binfo) {
      this.sock.send({ t: 'focus', f: 'browser' });
      this.setView('browser');
      return;
    }
    const btn = $<HTMLButtonElement>('#hbBtn', this.root);
    btn.disabled = true;
    btn.textContent = 'بيفتح…';
    try {
      let region = prefs.region;
      if (region === 'auto') {
        region = 'EU';
        try {
          const m = await loadHyperbeam();
          const info = await Promise.race([m.getRegionInfo(), new Promise<never>((_, j) => setTimeout(() => j(new Error('t')), 2500))]);
          if (info && ['EU', 'NA', 'AS'].includes(info.region)) region = info.region;
        } catch {
          /* أوروبا هي الأقرب لمصر */
        }
      }
      const r = await api<{ info?: BrowserInfo; error?: string; upstream?: number }>(`/api/rooms/${this.code}/browser`, {
        body: { k: this.key, uid: this.me, preset: prefs.preset, region },
        timeout: 30000
      });
      if (r.ok && r.data.info) {
        this.binfo = r.data.info;
        this.setView('browser');
      } else toast(this.browserError(r.status, r.data), 7000);
    } finally {
      btn.disabled = false;
      this.refreshBar();
    }
  }

  private browserError(status: number, d: { error?: string; upstream?: number }) {
    if (status === 0) return 'مش قادرين نوصل للسيرفر. اتأكد من النت.';
    if (status === 501) return 'المتصفح المشترك لسه متظبطش على السيرفر (HB_API_KEY).';
    if (d.upstream === 401 || d.upstream === 403) return 'مفتاح Hyperbeam اللي على السيرفر غلط.';
    if (d.upstream === 402) return 'الدقايق المجانية بتاعة Hyperbeam خلصت الشهر ده.';
    if (d.upstream === 429) return 'Hyperbeam مضغوط دلوقتي، جرب كمان دقيقة.';
    return 'Hyperbeam مش راضي يفتح المتصفح دلوقتي. جرب تاني.';
  }

  private async closeBrowser() {
    const r = await api(`/api/rooms/${this.code}/browser/close`, { body: { k: this.key, uid: this.me } });
    if (!r.ok) return toast('مش قادرين نقفل المتصفح دلوقتي');
    this.binfo = null;
    this.setView(this.fallback());
  }

  private async onBrowserGone(reason: string) {
    if (reason === 'sdk') {
      this.wait(null);
      return this.needTap('مكتبة المتصفح محمّلتش — دوس عشان نحاول تاني', () => this.binfo && this.browser.mount(this.binfo));
    }
    if (reason === 'load' || reason === 'offline') {
      this.wait(null);
      this.browser.unmount();
      this.needTap('مش قادرين نوصل للمتصفح — دوس عشان نحاول تاني', () => this.binfo && this.browser.mount(this.binfo));
      api(`/api/rooms/${this.code}/browser/check`, { body: { k: this.key } });
      return;
    }
    this.browser.unmount();
    toast(reason === 'inactive' ? 'المتصفح اتقفل عشان محدش استخدمه فترة.' : 'المتصفح اتقفل.', 5000);
    await api(`/api/rooms/${this.code}/browser/check`, { body: { k: this.key } });
  }

  /* ======================= الشير ======================= */

  private async iceConfig(): Promise<RTCConfiguration> {
    if (this.ice && Date.now() - this.ice.at < 30 * 60_000) return this.ice.cfg;
    const r = await api<{ iceServers?: RTCIceServer[] }>(`/api/rooms/${this.code}/ice?k=${encodeURIComponent(this.key)}`, { timeout: 6000 });
    const cfg: RTCConfiguration = {
      iceServers: r.ok && r.data.iceServers?.length ? r.data.iceServers : [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }],
      bundlePolicy: 'max-bundle'
    };
    if (r.ok) this.ice = { at: Date.now(), cfg };
    return cfg;
  }

  private async startShare() {
    let s: MediaStream | null = null;
    try {
      s = await this.share.start();
    } catch (e) {
      const n = (e as Error)?.name;
      if ((e as Error)?.message === 'unsupported') toast('الشير محتاج Chrome أو Edge على كمبيوتر.');
      else if (n !== 'NotAllowedError' && n !== 'AbortError') toast('مش قادرين نبدأ الشير.');
      return;
    }
    if (!s) return;
    this.iceConfig(); // نجهزها بدري
    this.sharer = this.me;
    this.sock.send({ t: 'share', on: true });
    this.setView('share');
    keepAwake();
    if (!s.getAudioTracks().length) toast('الشير شغال من غير صوت. اختار «تاب» وعلّم على «مشاركة صوت التاب».', 7000);
  }

  private stopMyShare() {
    if (!this.share.sharing && this.sharer !== this.me) return;
    this.share.stopSharing(true);
    this.sock.send({ t: 'share', on: false });
    if (this.sharer === this.me) this.sharer = null;
    this.setView(this.fallback());
  }

  private onRemoteStream(s: MediaStream | null) {
    const v = $<HTMLVideoElement>('#shareVideo', this.root);
    if (!s) {
      if (v.srcObject && this.sharer !== this.me) v.srcObject = null;
      return;
    }
    v.srcObject = s;
    v.muted = false;
    v.volume = prefs.volume;
    this.wait(null);
    v.play().catch(() => {
      v.muted = true;
      v.play().catch(() => {});
      this.needTap('دوس هنا عشان تسمع الصوت', () => {
        v.muted = false;
        v.play().catch(() => {});
      });
    });
    keepAwake();
  }

  /* ======================= الشات والريأكشنز ======================= */

  private showTyping(uid: string) {
    $('#typing', this.root).textContent = `${gx(this.gOf(uid), 'بيكتب', 'بتكتب')}…`;
    if (this.typingTimer) clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => this.hideTyping(), 3000);
  }
  private hideTyping() {
    $('#typing', this.root).textContent = '';
  }

  private float(e: string) {
    const s = document.createElement('span');
    s.className = 'fl';
    s.textContent = e;
    s.style.insetInlineStart = 8 + Math.random() * 80 + '%';
    $('#fx', this.root).appendChild(s);
    setTimeout(() => s.remove(), 2800);
  }

  /* ======================= الدعوة والإعدادات ======================= */

  private async invite() {
    const link = `${location.origin}${location.pathname}#/r/${this.code}/${this.key}`;
    const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> };
    if (nav.share && matchMedia('(pointer:coarse)').matches) {
      try {
        await nav.share({ title: 'سينما تعلوب وأرنوبة', text: 'تعالي نتفرج سوا 🎬', url: link });
        return;
      } catch {
        /* رجعنا للنسخ */
      }
    }
    try {
      await navigator.clipboard.writeText(link);
      toast('لينك الدعوة اتنسخ، ابعته 💌');
    } catch {
      const i = $<HTMLInputElement>('#urlIn', this.root);
      i.value = link;
      i.select();
      toast('انسخ اللينك من الخانة');
    }
  }

  private delArmed = 0;

  /** ضغطتين: الأولى تسأل، التانية (خلال 5 ثواني) تمسح */
  private async deleteRoom() {
    const btn = $<HTMLButtonElement>('#delRoom', this.root);
    if (Date.now() - this.delArmed > 5000) {
      this.delArmed = Date.now();
      btn.textContent = 'متأكد؟ دوس تاني للمسح';
      setTimeout(() => {
        if (Date.now() - this.delArmed >= 5000) btn.textContent = 'امسح الأوضة نهائياً';
      }, 5100);
      return;
    }
    this.delArmed = 0;
    btn.disabled = true;
    btn.textContent = 'بنمسح…';
    const r = await api(`/api/rooms/${this.code}/delete`, { body: { k: this.key, uid: this.me } });
    btn.disabled = false;
    btn.textContent = 'امسح الأوضة نهائياً';
    if (!r.ok) return toast('ماعرفناش نمسح، جرب تاني');
    this.forgetLocal();
    $<HTMLDialogElement>('#settings', this.root).close('cancel');
    location.hash = '#/';
    toast('الأوضة اتمسحت نهائياً');
  }

  private forgetLocal() {
    rooms.remove(this.code);
    try {
      localStorage.removeItem('cinema.pending.' + this.code);
    } catch {
      /* */
    }
  }

  private openSettings() {
    const r = this.root;
    this.delArmed = 0;
    $('#delRoom', r).textContent = 'امسح الأوضة نهائياً';
    $<HTMLInputElement>('#sName', r).value = prefs.name;
    $<HTMLInputElement>(prefs.g === 'f' ? '#sgf' : '#sgm', r).checked = true;
    $<HTMLSelectElement>('#sPreset', r).value = prefs.preset;
    $<HTMLSelectElement>('#sRegion', r).value = prefs.region;
    $<HTMLSelectElement>('#sShare', r).value = prefs.shareQ;
    $<HTMLDialogElement>('#settings', r).showModal();
  }

  private saveSettings() {
    const r = this.root;
    const dlg = $<HTMLDialogElement>('#settings', r);
    if (dlg.returnValue !== 'save') return;
    const n = cleanName($<HTMLInputElement>('#sName', r).value);
    const g = $<HTMLInputElement>('#sgf', r).checked ? 'f' : 'm';
    const changedWho = (n && n !== prefs.name) || g !== prefs.g;
    if (n) prefs.name = n;
    prefs.g = g;
    prefs.preset = $<HTMLSelectElement>('#sPreset', r).value;
    prefs.region = $<HTMLSelectElement>('#sRegion', r).value;
    prefs.shareQ = $<HTMLSelectElement>('#sShare', r).value as ShareQuality;
    savePrefs();
    if (changedWho) this.sock.rehello();
    toast('اتحفظ');
  }
}
import {
  BROWSER_PRESETS,
  BROWSER_REGIONS,
  PROTOCOL_VERSION,
  REACTIONS,
  cleanName,
  isHttpUrl,
  youtubeId,
  type BrowserInfo,
  type ClientMessage,
  type Focus,
  type MediaSource,
  type Member,
  type Playback,
  type ServerMessage
} from '@cinema/shared';
import { $, Disposer, api, gx, keepAwake, on, prefs, rooms, savePrefs, toast, wsUrl } from '../lib/core';
import { Clock } from '../net/Clock';
import { RoomSocket, type SocketState } from '../net/RoomSocket';
import { SyncEngine } from '../sync/SyncEngine';
import type { Player, PlayerEvents } from '../players/types';
import { YouTubePlayer } from '../players/YouTubePlayer';
import { HtmlPlayer } from '../players/HtmlPlayer';
import { ScreenShare, SHARE_QUALITY, type ShareQuality } from '../features/ScreenShare';
import { SharedBrowser, loadHyperbeam, toBrowserUrl } from '../features/SharedBrowser';
import { Chat } from '../features/Chat';

type View = 'idle' | 'media' | 'browser' | 'share';

const STATE_TEXT: Record<SocketState, string> = {
  connecting: 'بنوصل…',
  open: 'متصلين',
  reconnecting: 'النت بيقطع… بنرجّع الاتصال',
  offline: 'مفيش نت عندك',
  replaced: 'الأوضة مفتوحة في تاب تاني',
  invalid: 'اللينك ده مش صالح',
  outdated: 'فيه تحديث جديد'
};

const PRESET_LABEL: Record<string, string> = {
  movie: 'أفلام ومسلسلات — 720p سلس (الأنسب)',
  fhd: 'عالي — 1080p (محتاج نت قوي جداً)',
  sports: 'ماتشات — 720p بـ 60 فريم',
  eco: 'نت ضعيف — من غير تقطيع',
  text: 'قراية وتصفح — كلام حاد'
};
const REGION_LABEL: Record<string, string> = { auto: 'تلقائي — الأقرب ليكم', EU: 'أوروبا', AS: 'آسيا', NA: 'أمريكا' };
const SHARE_LABEL: Record<ShareQuality, string> = {
  eco: 'توفير نت — 480p',
  hd: 'سلس — 720p (الأنسب)',
  smooth: 'ماتشات — 720p بـ 60 فريم',
  fhd: 'عالي — 1080p'
};

export class RoomView {
  private dis = new Disposer();
  private clock = new Clock();
  private sock: RoomSocket;
  private sync: SyncEngine;
  private share: ScreenShare;
  private browser: SharedBrowser;
  private chat: Chat;
  private player: Player | null = null;
  private mediaKey = '';

  private me: string;
  private members: Member[] = [];
  private online = new Set<string>();
  private media: MediaSource | null = null;
  private pb: Playback | null = null;
  private binfo: BrowserInfo | null = null;
  private sharer: string | null = null;
  private view: View = 'idle';
  private ice: { at: number; cfg: RTCConfiguration } | null = null;
  private lastTyping = 0;
  private typingTimer: ReturnType<typeof setTimeout> | null = null;
  private firstWelcome = true;
  private tapAction: (() => void) | null = null;

  constructor(private root: HTMLElement, private code: string, private key: string) {
    this.me = prefs.uid;
    rooms.touch(code, key);
    root.innerHTML = this.html();

    this.sync = new SyncEngine({
      myUid: this.me,
      send: m => this.sendSync(m),
      serverNow: () => this.clock.now(),
      onWaiting: t => this.wait(t),
      onBlocked: () => this.needTap('دوس هنا عشان الفيديو يشتغل معاكم', () => this.sync.resume())
    });

    this.share = new ScreenShare({
      send: m => this.sock.send(m),
      ice: () => this.iceConfig(),
      quality: () => prefs.shareQ,
      onRemoteStream: s => this.onRemoteStream(s),
      onLocalEnded: () => this.stopMyShare(),
      onState: s => {
        if (this.view === 'share' && this.sharer !== this.me) this.wait(s === 'connected' ? null : s === 'failed' || s === 'disconnected' ? 'الشير بيقطع… بنرجّعه' : null);
      }
    });

    this.browser = new SharedBrowser($('#browserHost', root), {
      volume: () => prefs.volume,
      smooth: () => prefs.smooth,
      onState: s => {
        if (s === 'loading') this.wait('بنفتح المتصفح…');
        else if (s === 'playing') this.wait(null);
        else if (s === 'reconnecting') this.wait('بنظبط الاتصال بالمتصفح…');
        else if (s === 'failed') this.wait('الاتصال بالمتصفح وقع… بنحاول');
      },
      onGone: r => this.onBrowserGone(r),
      onCloseWarning: () => toast('المتصفح هيقفل قريب لو محدش استخدمه.', 6000)
    });

    this.chat = new Chat($('#list', root), {
      myUid: this.me,
      roomCode: code,
      send: m => this.sock.send(m),
      isOpen: () => this.sock.isOpen,
      overlay: $('#ovList', root)
    });

    this.sock = new RoomSocket({
      url: wsUrl(`/api/rooms/${code}/ws?k=${encodeURIComponent(key)}`),
      hello: (): ClientMessage => ({ t: 'hello', uid: this.me, name: prefs.name, g: prefs.g, v: PROTOCOL_VERSION }),
      onMessage: m => this.onMessage(m),
      onState: s => this.onSocketState(s),
      checkInvalid: async () => {
        const r = await api(`/api/rooms/${code}/check?k=${encodeURIComponent(key)}`, { timeout: 8000 });
        return r.status === 403 || r.status === 400;
      }
    });

    this.wire();
    this.setView('idle');
    this.sock.start();
    this.dis.interval(() => this.timeSync(), 20000);
    this.dis.interval(() => this.updateLatency(), 2000);
  }

  dispose() {
    this.sock.stop();
    this.sync.dispose();
    this.share.dispose();
    this.browser.unmount();
    this.unloadPlayer();
    this.chat.dispose();
    this.dis.dispose();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }

  /* ======================= القالب ======================= */

  private html() {
    const rx = REACTIONS.map(e => `<button class="rx" type="button" data-e="${e}" aria-label="ريأكشن">${e}</button>`).join('');
    const opt = (list: readonly string[], labels: Record<string, string>, cur: string) =>
      list.map(v => `<option value="${v}" ${v === cur ? 'selected' : ''}>${labels[v]}</option>`).join('');
    return `
<div class="room">
  <header class="top">
    <a class="brand" href="#/" aria-label="الرئيسية"><svg aria-hidden="true"><use href="#bunny"/></svg><b>سينما تعلوب وأرنوبة</b></a>
    <div class="people" id="people"></div>
    <span class="pill st-wait" id="st"><span class="dot"></span><span id="stTxt">بنوصل…</span><span class="lat" id="lat"></span></span>
    <button class="btn sm" type="button" id="invite">ابعت لينك الدعوة</button>
    <button class="btn sm ghost icon" type="button" id="setBtn" aria-label="الإعدادات">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>
    </button>
  </header>

  <div class="main">
    <section class="left">
      <div class="tools">
        <button class="btn hero" type="button" id="hbBtn">افتح المتصفح المشترك</button>
        <form class="src" id="srcForm" autocomplete="off">
          <input class="in" id="urlIn" dir="auto" enterkeyhint="go">
          <button class="btn" type="submit" id="goBtn">شغّل</button>
        </form>
        <button class="btn" type="button" id="shareBtn">شير تاب / شاشة</button>
      </div>

      <div class="theater" id="theater">
        <div class="stage" id="stage" data-view="idle">
          <div class="layer idle-layer"><div>
            <svg aria-hidden="true"><use href="#bunny"/></svg>
            <b>الشاشة جاهزة</b>
            <span>افتحوا المتصفح المشترك وتفرجوا على أي موقع، أو حطوا لينك يوتيوب.</span>
          </div></div>
          <div class="layer" id="playerHost"></div>
          <div class="layer" id="browserHost"></div>
          <video class="layer" id="shareVideo" playsinline autoplay></video>
          <span class="badge" id="badge"></span>
          <div class="wait" id="wait" hidden></div>
          <button class="tap" id="tap" type="button" hidden></button>
          <div class="fx" id="fx" aria-hidden="true"></div>
          <div class="ov" id="ov">
            <div id="ovList"></div>
            <form id="ovForm" autocomplete="off"><input class="in" id="ovIn" maxlength="2000" placeholder="اكتب…"></form>
          </div>
        </div>
        <div class="bar">
          <div class="rxs">${rx}</div>
          <label class="vol"><span>الصوت</span><input type="range" id="vol" min="0" max="100" aria-label="الصوت"></label>
          <button class="btn sm only-browser" type="button" id="smoothBtn"></button>
          <button class="btn sm" type="button" id="switchBtn" hidden></button>
          <button class="btn sm only-share-me" type="button" id="stopShareBtn">وقّف الشير</button>
          <button class="btn sm only-browser" type="button" id="closeBrowserBtn">اقفل المتصفح</button>
          <button class="btn sm" type="button" id="fsBtn">شاشة كاملة</button>
        </div>
      </div>
      <p class="tips" id="tips"></p>
    </section>

    <aside class="chat">
      <div class="chead">
        <span class="av" id="pAv">؟</span>
        <div><b id="pName">مستنيين حد يدخل</b><small id="typing"></small></div>
      </div>
      <div class="list" id="list" aria-live="polite"></div>
      <form class="cform" id="chatForm" autocomplete="off">
        <input class="in" id="chatIn" maxlength="2000" placeholder="اكتب رسالة…" enterkeyhint="send">
        <button class="btn pri" type="submit">ابعت</button>
      </form>
    </aside>
  </div>

  <dialog id="settings">
    <form method="dialog" id="setForm">
      <h2>الإعدادات</h2>
      <label class="l" for="sName">اسمك</label>
      <input class="in" id="sName" maxlength="24" required>
      <span class="l">أنا</span>
      <div class="seg"><input type="radio" name="sg" id="sgm" value="m"><label for="sgm">ولد</label><input type="radio" name="sg" id="sgf" value="f"><label for="sgf">بنت</label></div>
      <label class="l" for="sPreset">جودة المتصفح المشترك</label>
      <select class="in" id="sPreset">${opt(BROWSER_PRESETS, PRESET_LABEL, prefs.preset)}</select>
      <label class="l" for="sRegion">مكان سيرفر المتصفح</label>
      <select class="in" id="sRegion">${opt(BROWSER_REGIONS, REGION_LABEL, prefs.region)}</select>
      <p class="tips">الجودة والمكان بيتطبقوا أول ما تفتحوا متصفح جديد.</p>
      <label class="l" for="sShare">جودة الشير</label>
      <select class="in" id="sShare">${opt(Object.keys(SHARE_QUALITY), SHARE_LABEL, prefs.shareQ)}</select>
      <div class="row end"><button class="btn" value="cancel" formnovalidate>إلغاء</button><button class="btn pri" value="save">حفظ</button></div>
    </form>
  </dialog>

  <div class="blocker" id="blocker" hidden><div><p id="blockerTxt"></p><a class="btn pri" href="#/">الرئيسية</a></div></div>
</div>`;
  }

  /* ======================= الأحداث ======================= */

  private wire() {
    const r = this.root;
    const d = this.dis;

    on($('#hbBtn', r), 'click', () => this.openBrowser(), d);
    on($('#srcForm', r), 'submit', e => {
      e.preventDefault();
      const i = $<HTMLInputElement>('#urlIn', r);
      const v = i.value.trim();
      if (!v) return;
      if (this.submitLink(v)) i.value = '';
    }, d);
    on($('#shareBtn', r), 'click', () => (this.share.sharing ? this.stopMyShare() : this.startShare()), d);
    on($('#stopShareBtn', r), 'click', () => this.stopMyShare(), d);
    on($('#closeBrowserBtn', r), 'click', () => this.closeBrowser(), d);
    on($('#switchBtn', r), 'click', () => {
      const target: Exclude<Focus, 'share'> = this.view === 'browser' ? 'media' : 'browser';
      this.sock.send({ t: 'focus', f: target });
      this.setView(target);
    }, d);
    on($('#smoothBtn', r), 'click', () => {
      prefs.smooth = !prefs.smooth;
      savePrefs();
      this.browser.setSmooth(prefs.smooth);
      this.refreshBar();
      toast(prefs.smooth ? 'وضع الأفلام: صورة أنعم ومن غير تقطيع' : 'وضع التصفح: الماوس أسرع');
    }, d);

    const vol = $<HTMLInputElement>('#vol', r);
    vol.value = String(Math.round(prefs.volume * 100));
    on(vol, 'input', () => {
      prefs.volume = +vol.value / 100;
      savePrefs();
      this.player?.setVolume(prefs.volume);
      this.browser.setVolume(prefs.volume);
      const sv = $<HTMLVideoElement>('#shareVideo', r);
      sv.volume = prefs.volume;
      sv.muted = this.sharer === this.me || prefs.volume === 0;
    }, d);

    on($('#tap', r), 'click', () => {
      $('#tap', r).hidden = true;
      const a = this.tapAction;
      this.tapAction = null;
      a?.();
    }, d);

    on($('#fsBtn', r), 'click', async () => {
      const t = $('#theater', r) as HTMLElement & { webkitRequestFullscreen?: () => void };
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else if (t.requestFullscreen) await t.requestFullscreen();
        else if (t.webkitRequestFullscreen) t.webkitRequestFullscreen();
        else toast('الشاشة الكاملة مش مدعومة هنا');
      } catch {
        toast('الشاشة الكاملة مش مدعومة هنا');
      }
    }, d);
    on(document, 'fullscreenchange', () => {
      $('#fsBtn', r).textContent = document.fullscreenElement ? 'اخرج من الشاشة الكاملة' : 'شاشة كاملة';
    }, d);

    r.querySelectorAll<HTMLButtonElement>('.rx').forEach(b =>
      on(b, 'click', () => {
        const e = b.dataset.e as (typeof REACTIONS)[number];
        this.float(e);
        this.sock.send({ t: 'rx', e });
      }, d)
    );

    const sendChat = (input: HTMLInputElement) => {
      this.chat.submit(input.value);
      input.value = '';
    };
    on($('#chatForm', r), 'submit', e => {
      e.preventDefault();
      sendChat($('#chatIn', r));
    }, d);
    on($('#ovForm', r), 'submit', e => {
      e.preventDefault();
      sendChat($('#ovIn', r));
    }, d);
    const typing = () => {
      if (Date.now() - this.lastTyping > 1500) {
        this.lastTyping = Date.now();
        this.sock.send({ t: 'typing' });
      }
    };
    on($('#chatIn', r), 'input', typing, d);
    on($('#ovIn', r), 'input', typing, d);

    on($('#invite', r), 'click', () => this.invite(), d);
    on($('#setBtn', r), 'click', () => this.openSettings(), d);
    on($('#settings', r), 'close', () => this.saveSettings(), d);

    on(document, 'visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      keepAwake();
      if (this.view === 'media' && this.sync.leader === 'them') this.sock.send({ t: 'need' });
    }, d);
  }

  /* ======================= الشبكة ======================= */

  private onSocketState(s: SocketState) {
    const pill = $('#st', this.root);
    pill.className = 'pill ' + (s === 'open' ? 'st-ok' : s === 'connecting' || s === 'reconnecting' ? 'st-wait' : 'st-bad');
    $('#stTxt', this.root).textContent = STATE_TEXT[s];
    if (s !== 'open') $('#lat', this.root).textContent = '';
    if (s === 'replaced' || s === 'invalid' || s === 'outdated') {
      const txt =
        s === 'replaced'
          ? 'الأوضة دي مفتوحة في تاب أو جهاز تاني باسمك. اقفل التاني أو ارجع للرئيسية.'
          : s === 'invalid'
            ? 'لينك الأوضة ده مش صالح أو الأوضة اتمسحت.'
            : 'نزلت نسخة جديدة من الموقع. اعمل ريفريش للصفحة.';
      if (s === 'invalid') rooms.remove(this.code);
      $('#blockerTxt', this.root).textContent = txt;
      $('#blocker', this.root).hidden = false;
    }
  }

  private timeSync() {
    if (this.sock.isOpen) this.sock.send({ t: 'time', c: Date.now() });
  }

  private updateLatency() {
    if (!this.sock.isOpen) return;
    const parts = [this.clock.rtt ? this.clock.rtt + 'ms' : ''];
    const b = this.view === 'browser' ? this.browser.rtt : null;
    $('#lat', this.root).textContent = parts.filter(Boolean).join(' · ');
    $('#badge', this.root).textContent =
      this.view === 'browser' ? (b ? `المتصفح · ${Math.round(b)}ms` : 'المتصفح المشترك') : this.view === 'share' && this.sharer === this.me ? 'انت بتشيّر' : '';
  }

  private sendSync(m: ClientMessage) {
    if (m.t === 'pb') this.pb = { p: m.p, ct: m.ct, at: m.at, by: this.me, rev: this.pb?.rev ?? 0 };
    this.sock.send(m);
  }

  private onMessage(m: ServerMessage) {
    switch (m.t) {
      case 'welcome': {
        this.clock.reset();
        this.clock.sample(Date.now(), m.now); // تقريب أولي لحد ما العينات توصل
        [0, 150, 350, 700, 1200].forEach(ms => setTimeout(() => this.timeSync(), ms));
        this.setMembers(m.members, !this.firstWelcome);
        if (this.firstWelcome) this.chat.load(m.chat);
        else {
          for (const c of m.chat) this.chat.receive(c);
          this.chat.flush();
        }
        this.firstWelcome = false;
        this.media = m.media;
        this.pb = m.pb;
        this.binfo = m.browser;
        if (this.share.sharing) {
          // رجعنا بعد ما النت قطع واحنا بنشيّر
          this.sharer = this.me;
          this.sock.send({ t: 'share', on: true });
          this.setView('share');
        } else {
          this.sharer = m.sharer;
          this.setView((m.focus ?? this.fallback()) as View);
          if (this.view === 'media' && this.player?.ready && m.pb) this.sync.onRemotePlayback(m.pb, false);
        }
        return;
      }
      case 'time':
        this.clock.sample(m.c, m.s);
        return;
      case 'presence':
        this.setMembers(m.members, true);
        return;
      case 'chat':
        this.chat.receive(m.m);
        if (m.m.uid !== this.me) this.hideTyping();
        return;
      case 'typing':
        this.showTyping(m.uid);
        return;
      case 'rx':
        this.float(m.e);
        return;
      case 'media':
        this.media = m.src;
        this.pb = m.pb;
        if (m.src) this.chat.system(`${this.nameOf(m.by)} ${gx(this.gOf(m.by), 'شغّل', 'شغّلت')} ${m.src.kind === 'yt' ? 'فيديو يوتيوب' : 'فيديو'}`);
        this.setView(m.src ? 'media' : this.fallback());
        return;
      case 'pb':
        this.pb = m.pb;
        if (this.view === 'media') this.sync.onRemotePlayback(m.pb, m.hb);
        return;
      case 'buf':
        if (this.view === 'media') this.sync.onRemoteBuffer(m.on);
        return;
      case 'need':
        if (this.view === 'media') this.sync.onNeed();
        return;
      case 'share':
        if (m.on) {
          if (this.share.sharing && m.uid !== this.me) {
            this.share.stopSharing(true);
            toast(`${this.nameOf(m.uid)} ${gx(this.gOf(m.uid), 'بدأ', 'بدأت')} شير، فالشير بتاعك وقف`);
          }
          this.sharer = m.uid;
          this.setView('share');
        } else if (this.sharer === m.uid) {
          this.sharer = null;
          if (this.view === 'share') this.setView(this.fallback());
        }
        return;
      case 'rtc':
        this.share.onSignal(m.from, m.d);
        return;
      case 'browser':
        this.binfo = m.info;
        if (m.info) {
          if (m.by && m.by !== this.me) this.chat.system(`${this.nameOf(m.by)} ${gx(this.gOf(m.by), 'فتح', 'فتحت')} المتصفح المشترك`);
          this.setView('browser');
        } else {
          if (m.by && m.by !== this.me) this.chat.system(`${this.nameOf(m.by)} ${gx(this.gOf(m.by), 'قفل', 'قفلت')} المتصفح`);
          if (this.view === 'browser') this.setView(this.fallback());
        }
        return;
      case 'nav':
        if (this.view === 'browser') this.browser.navigate(m.url);
        return;
      case 'focus':
        if (this.share.sharing && m.f !== 'share') this.stopMyShare();
        this.setView((m.f ?? this.fallback()) as View);
        return;
      case 'error':
        if (m.code === 'version') this.onSocketState('outdated');
        return;
    }
  }

  private setMembers(list: Member[], announce: boolean) {
    const before = this.online;
    this.members = list;
    this.online = new Set(list.filter(x => x.online).map(x => x.uid));
    if (announce) {
      for (const u of this.online) if (!before.has(u) && u !== this.me) this.chat.system(`${this.nameOf(u)} ${gx(this.gOf(u), 'دخل', 'دخلت')}`);
      for (const u of before) if (!this.online.has(u) && u !== this.me) this.chat.system(`${this.nameOf(u)} ${gx(this.gOf(u), 'خرج', 'خرجت')}`);
    }
    const partner = list.find(x => x.uid !== this.me && x.online) ?? list.find(x => x.uid !== this.me);
    $('#pName', this.root).textContent = partner ? partner.name : 'مستنيين حد يدخل';
    const av = $('#pAv', this.root);
    av.textContent = partner ? partner.name.slice(0, 1) : '؟';
    av.classList.toggle('on', !!partner?.online);
    this.sync.partnerName = partner?.name ?? '';
    const people = $('#people', this.root);
    people.textContent = '';
    for (const x of list.filter(x => x.online)) {
      const s = document.createElement('span');
      s.className = 'person' + (x.uid === this.me ? ' me' : '');
      s.textContent = x.uid === this.me ? 'انت' : x.name;
      people.appendChild(s);
    }
  }

  private nameOf(uid: string) {
    return this.members.find(x => x.uid === uid)?.name ?? 'حد';
  }
  private gOf(uid: string) {
    return this.members.find(x => x.uid === uid)?.g;
  }

  /* ======================= العرض ======================= */

  private fallback(): View {
    return this.binfo ? 'browser' : this.media ? 'media' : 'idle';
  }

  private setView(v: View) {
    if (v === 'browser' && !this.binfo) v = this.fallback();
    if (v === 'media' && !this.media) v = this.fallback();
    if (v === 'share' && !this.sharer) v = this.fallback();
    if (v === 'browser' && !this.binfo) v = this.media ? 'media' : 'idle';
    this.view = v;
    $('#stage', this.root).dataset.view = v;

    if (v !== 'media') this.unloadPlayer();
    if (v !== 'browser') this.browser.unmount();
    if (v !== 'share') {
      if (this.share.sharing) {
        this.share.stopSharing(true);
        this.sock.send({ t: 'share', on: false });
      }
      this.share.unwatch();
      $<HTMLVideoElement>('#shareVideo', this.root).srcObject = null;
    }
    if (v === 'idle' || v === 'browser') this.wait(null);
    $('#tap', this.root).hidden = true;

    if (v === 'media') this.ensurePlayer();
    if (v === 'browser' && this.binfo) this.browser.mount(this.binfo);
    if (v === 'share' && this.sharer) {
      const sv = $<HTMLVideoElement>('#shareVideo', this.root);
      if (this.sharer === this.me) {
        sv.srcObject = this.share.localStream;
        sv.muted = true;
        sv.play().catch(() => {});
        this.wait(null);
      } else {
        this.wait(`بنوصّل شير ${this.nameOf(this.sharer)}…`);
        this.share.watch(this.sharer);
      }
    }
    this.refreshBar();
  }

  private refreshBar() {
    const r = this.root;
    const v = this.view;
    r.classList.toggle('v-browser', v === 'browser');
    r.classList.toggle('v-share-me', v === 'share' && this.sharer === this.me);
    $('#smoothBtn', r).textContent = prefs.smooth ? 'وضع الأفلام' : 'وضع التصفح';
    const sw = $<HTMLButtonElement>('#switchBtn', r);
    sw.hidden = !((v === 'browser' && this.media) || (v === 'media' && this.binfo));
    sw.textContent = v === 'browser' ? 'ارجع للفيديو' : 'ارجع للمتصفح';
    $('#hbBtn', r).textContent = this.binfo ? (v === 'browser' ? 'المتصفح المشترك مفتوح' : 'ارجع للمتصفح المشترك') : 'افتح المتصفح المشترك';
    $('#shareBtn', r).textContent = this.share.sharing ? 'وقّف الشير' : 'شير تاب / شاشة';
    const url = $<HTMLInputElement>('#urlIn', r);
    url.placeholder = v === 'browser' ? 'اكتب لينك أو كلمة بحث وهتفتح جوه المتصفح المشترك' : 'لينك يوتيوب أو لينك فيديو مباشر (mp4 / m3u8)';
    $('#goBtn', r).textContent = v === 'browser' ? 'افتح' : 'شغّل';
    $('#tips', r).textContent =
      v === 'browser'
        ? 'انتو الاتنين بتتحكموا في نفس المتصفح. لو الصورة بتقطع، جرّب «وضع الأفلام» أو جودة «نت ضعيف» من الإعدادات.'
        : 'الشير: اختار «تاب Chrome» وعلّم على «مشاركة صوت التاب». مواقع زي نتفليكس وشاهد بتطلع سودا في الشير، افتحوها في المتصفح المشترك.';
  }

  private wait(text: string | null) {
    const w = $('#wait', this.root);
    w.hidden = !text;
    if (text) w.textContent = text;
  }

  private needTap(text: string, action: () => void) {
    const t = $('#tap', this.root);
    t.textContent = text;
    t.hidden = false;
    this.tapAction = action;
  }

  /* ======================= الفيديو المتزامن ======================= */

  private submitLink(v: string): boolean {
    if (this.view === 'browser') {
      const url = toBrowserUrl(v);
      if (!url) return false;
      this.browser.navigate(url).then(ok => {
        if (!ok) {
          if (this.online.size > 1) this.sock.send({ t: 'nav', url });
          else toast('اكتب اللينك في شريط العنوان جوه المتصفح نفسه');
        }
      });
      return true;
    }
    const id = youtubeId(v);
    let src: MediaSource | null = null;
    if (id) src = { kind: 'yt', id };
    else if (isHttpUrl(v)) src = { kind: 'url', url: v };
    else if (isHttpUrl('https://' + v)) src = { kind: 'url', url: 'https://' + v };
    if (!src) {
      toast('حط لينك يوتيوب أو لينك فيديو مباشر');
      return false;
    }
    this.media = src;
    this.pb = { p: false, ct: 0, at: this.clock.now(), by: this.me, rev: this.pb?.rev ?? 0 };
    this.sock.send({ t: 'media', src });
    this.mediaKey = '';
    this.setView('media');
    return true;
  }

  private ensurePlayer() {
    if (!this.media) return;
    const key = JSON.stringify(this.media);
    if (this.player && this.mediaKey === key) return;
    this.unloadPlayer();
    this.mediaKey = key;
    const host = $('#playerHost', this.root);
    const ev: PlayerEvents = {
      ready: () => this.sync.onReady(),
      play: () => {
        keepAwake();
        this.sync.onLocal('play');
      },
      pause: () => this.sync.onLocal('pause'),
      seek: () => this.sync.onLocal('seek'),
      bufferStart: () => this.sync.onBufferStart(),
      bufferEnd: () => {
        this.sync.onBufferEnd();
        $('#tap', this.root).hidden = true;
      },
      blocked: () => this.needTap('دوس هنا عشان الفيديو يشتغل معاكم', () => this.sync.resume()),
      error: msg => toast(msg, 7000)
    };
    this.player =
      this.media.kind === 'yt' ? new YouTubePlayer(host, this.media.id, ev, prefs.volume) : new HtmlPlayer(host, this.media.url, ev, prefs.volume);
    this.sync.attach(this.player, this.pb);
  }

  private unloadPlayer() {
    if (!this.player) return;
    this.sync.detach();
    this.player.destroy();
    this.player = null;
    this.mediaKey = '';
    $('#playerHost', this.root).textContent = '';
  }

  /* ======================= المتصفح المشترك ======================= */

  private async openBrowser() {
    if (this.binfo) {
      this.sock.send({ t: 'focus', f: 'browser' });
      this.setView('browser');
      return;
    }
    const btn = $<HTMLButtonElement>('#hbBtn', this.root);
    btn.disabled = true;
    btn.textContent = 'بيفتح…';
    try {
      let region = prefs.region;
      if (region === 'auto') {
        region = 'EU';
        try {
          const m = await loadHyperbeam();
          const info = await Promise.race([m.getRegionInfo(), new Promise<never>((_, j) => setTimeout(() => j(new Error('t')), 2500))]);
          if (info && ['EU', 'NA', 'AS'].includes(info.region)) region = info.region;
        } catch {
          /* أوروبا هي الأقرب لمصر */
        }
      }
      const r = await api<{ info?: BrowserInfo; error?: string; upstream?: number }>(`/api/rooms/${this.code}/browser`, {
        body: { k: this.key, uid: this.me, preset: prefs.preset, region },
        timeout: 30000
      });
      if (r.ok && r.data.info) {
        this.binfo = r.data.info;
        this.setView('browser');
      } else toast(this.browserError(r.status, r.data), 7000);
    } finally {
      btn.disabled = false;
      this.refreshBar();
    }
  }

  private browserError(status: number, d: { error?: string; upstream?: number }) {
    if (status === 0) return 'مش قادرين نوصل للسيرفر. اتأكد من النت.';
    if (status === 501) return 'المتصفح المشترك لسه متظبطش على السيرفر (HB_API_KEY).';
    if (d.upstream === 401 || d.upstream === 403) return 'مفتاح Hyperbeam اللي على السيرفر غلط.';
    if (d.upstream === 402) return 'الدقايق المجانية بتاعة Hyperbeam خلصت الشهر ده.';
    if (d.upstream === 429) return 'Hyperbeam مضغوط دلوقتي، جرب كمان دقيقة.';
    return 'Hyperbeam مش راضي يفتح المتصفح دلوقتي. جرب تاني.';
  }

  private async closeBrowser() {
    const r = await api(`/api/rooms/${this.code}/browser/close`, { body: { k: this.key, uid: this.me } });
    if (!r.ok) return toast('مش قادرين نقفل المتصفح دلوقتي');
    this.binfo = null;
    this.setView(this.fallback());
  }

  private async onBrowserGone(reason: string) {
    if (reason === 'sdk') {
      this.wait(null);
      return this.needTap('مكتبة المتصفح محمّلتش — دوس عشان نحاول تاني', () => this.binfo && this.browser.mount(this.binfo));
    }
    if (reason === 'load' || reason === 'offline') {
      this.wait(null);
      this.browser.unmount();
      this.needTap('مش قادرين نوصل للمتصفح — دوس عشان نحاول تاني', () => this.binfo && this.browser.mount(this.binfo));
      api(`/api/rooms/${this.code}/browser/check`, { body: { k: this.key } });
      return;
    }
    this.browser.unmount();
    toast(reason === 'inactive' ? 'المتصفح اتقفل عشان محدش استخدمه فترة.' : 'المتصفح اتقفل.', 5000);
    await api(`/api/rooms/${this.code}/browser/check`, { body: { k: this.key } });
  }

  /* ======================= الشير ======================= */

  private async iceConfig(): Promise<RTCConfiguration> {
    if (this.ice && Date.now() - this.ice.at < 30 * 60_000) return this.ice.cfg;
    const r = await api<{ iceServers?: RTCIceServer[] }>(`/api/rooms/${this.code}/ice?k=${encodeURIComponent(this.key)}`, { timeout: 6000 });
    const cfg: RTCConfiguration = {
      iceServers: r.ok && r.data.iceServers?.length ? r.data.iceServers : [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }],
      bundlePolicy: 'max-bundle'
    };
    if (r.ok) this.ice = { at: Date.now(), cfg };
    return cfg;
  }

  private async startShare() {
    let s: MediaStream | null = null;
    try {
      s = await this.share.start();
    } catch (e) {
      const n = (e as Error)?.name;
      if ((e as Error)?.message === 'unsupported') toast('الشير محتاج Chrome أو Edge على كمبيوتر.');
      else if (n !== 'NotAllowedError' && n !== 'AbortError') toast('مش قادرين نبدأ الشير.');
      return;
    }
    if (!s) return;
    this.iceConfig(); // نجهزها بدري
    this.sharer = this.me;
    this.sock.send({ t: 'share', on: true });
    this.setView('share');
    keepAwake();
    if (!s.getAudioTracks().length) toast('الشير شغال من غير صوت. اختار «تاب» وعلّم على «مشاركة صوت التاب».', 7000);
  }

  private stopMyShare() {
    if (!this.share.sharing && this.sharer !== this.me) return;
    this.share.stopSharing(true);
    this.sock.send({ t: 'share', on: false });
    if (this.sharer === this.me) this.sharer = null;
    this.setView(this.fallback());
  }

  private onRemoteStream(s: MediaStream | null) {
    const v = $<HTMLVideoElement>('#shareVideo', this.root);
    if (!s) {
      if (v.srcObject && this.sharer !== this.me) v.srcObject = null;
      return;
    }
    v.srcObject = s;
    v.muted = false;
    v.volume = prefs.volume;
    this.wait(null);
    v.play().catch(() => {
      v.muted = true;
      v.play().catch(() => {});
      this.needTap('دوس هنا عشان تسمع الصوت', () => {
        v.muted = false;
        v.play().catch(() => {});
      });
    });
    keepAwake();
  }

  /* ======================= الشات والريأكشنز ======================= */

  private showTyping(uid: string) {
    $('#typing', this.root).textContent = `${gx(this.gOf(uid), 'بيكتب', 'بتكتب')}…`;
    if (this.typingTimer) clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => this.hideTyping(), 3000);
  }
  private hideTyping() {
    $('#typing', this.root).textContent = '';
  }

  private float(e: string) {
    const s = document.createElement('span');
    s.className = 'fl';
    s.textContent = e;
    s.style.insetInlineStart = 8 + Math.random() * 80 + '%';
    $('#fx', this.root).appendChild(s);
    setTimeout(() => s.remove(), 2800);
  }

  /* ======================= الدعوة والإعدادات ======================= */

  private async invite() {
    const link = `${location.origin}${location.pathname}#/r/${this.code}/${this.key}`;
    const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> };
    if (nav.share && matchMedia('(pointer:coarse)').matches) {
      try {
        await nav.share({ title: 'سينما تعلوب وأرنوبة', text: 'تعالي نتفرج سوا 🎬', url: link });
        return;
      } catch {
        /* رجعنا للنسخ */
      }
    }
    try {
      await navigator.clipboard.writeText(link);
      toast('لينك الدعوة اتنسخ، ابعته 💌');
    } catch {
      const i = $<HTMLInputElement>('#urlIn', this.root);
      i.value = link;
      i.select();
      toast('انسخ اللينك من الخانة');
    }
  }

  private openSettings() {
    const r = this.root;
    $<HTMLInputElement>('#sName', r).value = prefs.name;
    $<HTMLInputElement>(prefs.g === 'f' ? '#sgf' : '#sgm', r).checked = true;
    $<HTMLSelectElement>('#sPreset', r).value = prefs.preset;
    $<HTMLSelectElement>('#sRegion', r).value = prefs.region;
    $<HTMLSelectElement>('#sShare', r).value = prefs.shareQ;
    $<HTMLDialogElement>('#settings', r).showModal();
  }

  private saveSettings() {
    const r = this.root;
    const dlg = $<HTMLDialogElement>('#settings', r);
    if (dlg.returnValue !== 'save') return;
    const n = cleanName($<HTMLInputElement>('#sName', r).value);
    const g = $<HTMLInputElement>('#sgf', r).checked ? 'f' : 'm';
    const changedWho = (n && n !== prefs.name) || g !== prefs.g;
    if (n) prefs.name = n;
    prefs.g = g;
    prefs.preset = $<HTMLSelectElement>('#sPreset', r).value;
    prefs.region = $<HTMLSelectElement>('#sRegion', r).value;
    prefs.shareQ = $<HTMLSelectElement>('#sShare', r).value as ShareQuality;
    savePrefs();
    if (changedWho) this.sock.rehello();
    toast('اتحفظ');
  }
}
