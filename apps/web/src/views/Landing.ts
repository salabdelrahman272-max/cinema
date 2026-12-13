import { cleanName } from '@cinema/shared';
import { $, Disposer, api, on, session, setUser, toast, type RoomItem, type User } from '../lib/core';

interface Opts {
  /** جاي من لينك دعوة: بعد الدخول بيكمل على الأوضة */
  invite: boolean;
  onDone(): void;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** صفحة البداية: الدخول / حساب جديد، وبعدها أوضي والأوض اللي اتعزمت عليها */
export class Landing {
  private dis = new Disposer();
  private delArmed = '';

  constructor(private root: HTMLElement, private o: Opts) {
    if (session.user) {
      root.innerHTML = this.homeHtml(session.user);
      this.wireHome();
      void this.loadRooms();
      void this.health();
    } else {
      root.innerHTML = this.authHtml();
      this.wireAuth();
    }
  }

  dispose() {
    this.dis.dispose();
  }

  /* ================= الدخول ================= */

  private authHtml() {
    return `
<main class="land">
  <section class="card ticket">
    <header class="tk-head">
      <svg class="seats" aria-hidden="true"><use href="#seats"/></svg>
      <h1>سينما تعلوب وأرنوبة</h1>
      <p class="sub">${this.o.invite ? 'اتعزمت على أوضة. ادخل بحسابك أو اعمل حساب في ثانية وهتدخل على طول.' : 'نتفرج سوا في نفس اللحظة، ونتكلم واحنا بنتفرج.'}</p>
    </header>
    <div class="tk-stub">
    <div class="seg tabs" role="tablist">
      <input type="radio" name="mode" id="mLogin" value="login" checked><label for="mLogin">دخول</label>
      <input type="radio" name="mode" id="mSignup" value="signup"><label for="mSignup">حساب جديد</label>
    </div>
    <form id="authForm" novalidate>
      <div class="only-signup" hidden>
        <label class="l" for="name">اسمك اللي هيظهر للناس</label>
        <input class="in" id="name" maxlength="24" autocomplete="nickname">
        <span class="l">أنا</span>
        <div class="seg" role="radiogroup">
          <input type="radio" name="g" id="gm" value="m" checked><label for="gm">ولد</label>
          <input type="radio" name="g" id="gf" value="f"><label for="gf">بنت</label>
        </div>
      </div>
      <label class="l" for="email">الإيميل</label>
      <input class="in" id="email" type="email" dir="ltr" autocomplete="email" required>
      <label class="l" for="password">كلمة السر</label>
      <input class="in" id="password" type="password" dir="ltr" autocomplete="current-password" required>
      <p class="tips only-signup" hidden>8 حروف على الأقل.</p>
      <button class="btn pri wide" type="submit" id="authBtn">ادخل</button>
    </form>
    </div>
  </section>
</main>`;
  }

  private wireAuth() {
    const r = this.root;
    const signup = () => $<HTMLInputElement>('#mSignup', r).checked;
    const sync = () => {
      r.querySelectorAll<HTMLElement>('.only-signup').forEach(el => (el.hidden = !signup()));
      $('#authBtn', r).textContent = signup() ? 'اعمل الحساب' : 'ادخل';
      $<HTMLInputElement>('#password', r).autocomplete = signup() ? 'new-password' : 'current-password';
    };
    on($('#mLogin', r), 'change', sync, this.dis);
    on($('#mSignup', r), 'change', sync, this.dis);

    on($('#authForm', r), 'submit', async e => {
      e.preventDefault();
      const email = $<HTMLInputElement>('#email', r).value.trim();
      const password = $<HTMLInputElement>('#password', r).value;
      const isUp = signup();
      const name = cleanName($<HTMLInputElement>('#name', r).value);
      if (!email.includes('@')) return toast('اكتب إيميل صح');
      if (isUp && !name) return toast('اكتب اسمك');
      if (isUp && password.length < 8) return toast('كلمة السر لازم تبقى 8 حروف على الأقل');
      if (!password) return toast('اكتب كلمة السر');
      const btn = $<HTMLButtonElement>('#authBtn', r);
      btn.disabled = true;
      const res = await api<{ user?: User; error?: string }>(isUp ? '/api/auth/signup' : '/api/auth/login', {
        body: isUp ? { email, password, name, g: $<HTMLInputElement>('#gf', r).checked ? 'f' : 'm' } : { email, password }
      });
      btn.disabled = false;
      if (res.ok && res.data.user) {
        setUser(res.data.user);
        return this.o.onDone();
      }
      const err = res.data.error;
      toast(
        res.status === 0
          ? 'مش قادرين نوصل للسيرفر. اتأكد من النت.'
          : err === 'taken'
            ? 'الإيميل ده عليه حساب بالفعل. ادخل بيه.'
            : err === 'wrong'
              ? 'الإيميل أو كلمة السر غلط'
              : err === 'locked'
                ? 'محاولات غلط كتير. استنى ربع ساعة وجرب تاني.'
                : err === 'email'
                  ? 'الإيميل ده مش صالح'
                  : err === 'password'
                    ? 'كلمة السر لازم تبقى 8 حروف على الأقل'
                    : 'حصلت مشكلة، جرب تاني'
      );
    }, this.dis);
  }

  /* ================= الرئيسية ================= */

  private homeHtml(u: User) {
    return `
<main class="land">
  <section class="card ticket">
    <header class="tk-head">
      <div class="who-bar"><span>أهلاً يا <b>${esc(u.name)}</b></span><button class="btn sm ghost" type="button" id="logout">خروج</button></div>
      <svg class="seats" aria-hidden="true"><use href="#seats"/></svg>
      <h1>سينما تعلوب وأرنوبة</h1>
    </header>
    <div class="tk-stub">
    <div class="warn" id="health" hidden></div>
    <form id="createForm" novalidate>
      <label class="l" for="title">اسم الأوضة الجديدة</label>
      <input class="in" id="title" maxlength="24" placeholder="مثلاً: فيلم الويكند">
      <button class="btn pri wide" type="submit" id="create">افتح أوضة جديدة</button>
    </form>
    <div id="roomsBox"><p class="tips">بنجيب أوضك…</p></div>
    <div class="join">
      <label class="l" for="invite">أو الصق لينك دعوة</label>
      <div class="row"><input class="in" id="invite" dir="ltr" placeholder="https://…#/r/…"><button class="btn" type="button" id="joinBtn">ادخل</button></div>
    </div>
    </div>
  </section>
</main>`;
  }

  private wireHome() {
    const r = this.root;
    on($('#logout', r), 'click', async () => {
      await api('/api/auth/logout', { body: {} });
      setUser(null);
      location.hash = '#/';
      this.o.onDone();
    }, this.dis);

    on($('#createForm', r), 'submit', async e => {
      e.preventDefault();
      const btn = $<HTMLButtonElement>('#create', r);
      btn.disabled = true;
      btn.textContent = 'بنجهز الأوضة…';
      const res = await api<{ code?: string; key?: string; error?: string }>('/api/rooms', {
        body: { title: cleanName($<HTMLInputElement>('#title', r).value) }
      });
      btn.disabled = false;
      btn.textContent = 'افتح أوضة جديدة';
      if (res.ok && res.data.code && res.data.key) location.hash = `#/r/${res.data.code}/${res.data.key}`;
      else if (res.status === 401) this.signedOut();
      else if (res.data.error === 'limit') toast('وصلت لأقصى عدد أوض. امسح أوضة قديمة الأول.');
      else if (res.status === 0) toast('مش قادرين نوصل للسيرفر. اتأكد من النت.');
      else toast('السيرفر مش جاهز (' + (res.data.error || res.status) + ')');
    }, this.dis);

    on($('#joinBtn', r), 'click', () => {
      const v = $<HTMLInputElement>('#invite', r).value.trim();
      const i = v.indexOf('#/r/');
      if (i < 0) return toast('ده مش لينك دعوة');
      location.hash = v.slice(i);
    }, this.dis);
  }

  private signedOut() {
    setUser(null);
    toast('الجلسة خلصت، ادخل تاني');
    this.o.onDone();
  }

  private async loadRooms() {
    const res = await api<{ rooms?: RoomItem[] }>('/api/rooms', { timeout: 10000 });
    const box = this.root.querySelector<HTMLElement>('#roomsBox');
    if (!box) return;
    if (res.status === 401) return this.signedOut();
    if (!res.ok || !res.data.rooms) {
      box.innerHTML = '<p class="tips">مش قادرين نجيب أوضك دلوقتي.</p>';
      return;
    }
    const me = session.user!.id;
    const mine = res.data.rooms.filter(x => x.owner === me);
    const others = res.data.rooms.filter(x => x.owner !== me);
    const item = (x: RoomItem, own: boolean) => `
      <div class="saved-row" data-code="${x.code}">
        <a class="room-link" href="#/r/${x.code}/${x.key}" data-code="${x.code}">${esc(x.title)}${own ? '' : ` <small>من ${esc(x.ownerName || '')}</small>`}</a>
        ${
          own
            ? `<button class="btn sm bad del" type="button" data-code="${x.code}" data-key="${x.key}" title="امسح الأوضة نهائياً" aria-label="امسح الأوضة نهائياً">امسح</button>`
            : `<button class="btn sm ghost forget" type="button" data-code="${x.code}" title="شيلها من لستتي" aria-label="شيلها من لستتي">شيلها</button>`
        }
      </div>`;
    box.innerHTML =
      (mine.length ? `<div class="saved"><span class="l">أوضي</span>${mine.map(x => item(x, true)).join('')}</div>` : '') +
      (others.length ? `<div class="saved"><span class="l">أوض اتعزمت عليها</span>${others.map(x => item(x, false)).join('')}</div>` : '') +
      (!mine.length && !others.length ? '<p class="tips">لسه معندكش أوض. افتح واحدة وابعت لينكها للي هتتفرج معاه.</p>' : '');

    box.querySelectorAll<HTMLButtonElement>('.forget').forEach(b =>
      on(b, 'click', async () => {
        const res = await api(`/api/rooms/${b.dataset.code}/leave`, { body: {} });
        if (!res.ok) return toast('ماعرفناش نشيلها، جرب تاني');
        b.closest('.saved-row')?.remove();
        toast('اتشالت من لستتك');
      }, this.dis)
    );
    box.querySelectorAll<HTMLButtonElement>('.del').forEach(b =>
      on(b, 'click', async () => {
        const code = b.dataset.code!;
        if (this.delArmed !== code) {
          this.delArmed = code;
          b.textContent = 'متأكد؟';
          setTimeout(() => {
            if (this.delArmed === code) {
              this.delArmed = '';
              b.textContent = 'امسح';
            }
          }, 5000);
          return;
        }
        this.delArmed = '';
        b.disabled = true;
        const res = await api(`/api/rooms/${code}/delete`, { body: { k: b.dataset.key } });
        b.disabled = false;
        if (!res.ok) {
          b.textContent = 'امسح';
          return toast('ماعرفناش نمسحها، جرب تاني');
        }
        try {
          localStorage.removeItem('cinema.pending.' + code);
        } catch {
          /* */
        }
        b.closest('.saved-row')?.remove();
        toast('الأوضة اتمسحت نهائياً');
      }, this.dis)
    );
  }

  private async health() {
    const res = await api<{ ok?: boolean; browser?: boolean }>('/api/health', { timeout: 8000 });
    const box = this.root.querySelector<HTMLElement>('#health');
    if (!box) return;
    if (!res.ok) {
      box.textContent = 'السيرفر مش بيرد دلوقتي. لو لسه رافع الموقع، استنى دقيقة.';
      box.hidden = false;
    }
  }
}
