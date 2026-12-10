import { cleanName } from '@cinema/shared';
import { $, Disposer, api, on, prefs, rooms, savePrefs, toast } from '../lib/core';

interface Opts {
  gate: boolean;
  onDone(): void;
}

/** صفحة البداية: الاسم، وفتح أوضة جديدة، أو الرجوع لأوضتكم */
export class Landing {
  private dis = new Disposer();

  constructor(private root: HTMLElement, private o: Opts) {
    root.innerHTML = this.html();
    this.wire();
    if (!o.gate) this.health();
  }

  dispose() {
    this.dis.dispose();
  }

  private html() {
    const saved = rooms.list();
    return `
<main class="land">
  <section class="card">
    <svg class="bun" aria-hidden="true"><use href="#bunny"/></svg>
    <h1>سينما تعلوب وأرنوبة</h1>
    <p class="sub">نتفرج سوا في نفس اللحظة، ونتكلم واحنا بنتفرج.</p>
    <div class="warn" id="health" hidden></div>
    <form id="who" autocomplete="off" novalidate>
      <label class="l" for="name">اسمك</label>
      <input class="in" id="name" maxlength="24" required>
      <span class="l">أنا</span>
      <div class="seg" role="radiogroup">
        <input type="radio" name="g" id="gm" value="m"><label for="gm">ولد</label>
        <input type="radio" name="g" id="gf" value="f"><label for="gf">بنت</label>
      </div>
      ${
        this.o.gate
          ? `<button class="btn pri wide" type="submit" id="enter">ادخل الأوضة</button>`
          : `
      ${
        saved.length
          ? `<div class="saved"><span class="l">أوضكم</span>${saved
              .map(
                r =>
                  `<div class="saved-row"><a class="btn wide room-link" href="#/r/${r.code}/${r.key}" data-code="${r.code}">ادخل الأوضة <code>${r.code}</code></a><button class="btn icon forget" type="button" data-code="${r.code}" title="شيلها من الجهاز ده" aria-label="شيلها من الجهاز ده">✕</button></div>`
              )
              .join('')}</div>`
          : ''
      }
      <details class="create" ${saved.length ? '' : 'open'}>
        <summary>افتح أوضة جديدة</summary>
        <label class="l" for="pass">كلمة سر السينما</label>
        <input class="in" id="pass" type="password" dir="ltr" autocomplete="current-password">
        <label class="chk"><input type="checkbox" id="remember"> افتكرها على الجهاز ده</label>
        <button class="btn pri wide" type="submit" id="create">افتح أوضة جديدة</button>
      </details>
      <div class="join">
        <label class="l" for="invite">أو الصق لينك الدعوة</label>
        <div class="row"><input class="in" id="invite" dir="ltr" placeholder="https://…#/r/…"><button class="btn" type="button" id="joinBtn">ادخل</button></div>
      </div>`
      }
    </form>
  </section>
</main>`;
  }

  private wire() {
    const name = $<HTMLInputElement>('#name', this.root);
    name.value = prefs.name || (prefs.g === 'f' ? 'أرنوبة' : 'تعلوب');
    ($<HTMLInputElement>(prefs.g === 'f' ? '#gf' : '#gm', this.root)).checked = true;
    for (const id of ['#gm', '#gf']) {
      on($(id, this.root), 'change', () => {
        const n = name.value.trim();
        if (!n || n === 'تعلوب' || n === 'أرنوبة') name.value = $<HTMLInputElement>('#gf', this.root).checked ? 'أرنوبة' : 'تعلوب';
      }, this.dis);
    }

    const saveWho = (): boolean => {
      const n = cleanName(name.value);
      if (!n) {
        name.focus();
        toast('اكتب اسمك الأول');
        return false;
      }
      prefs.name = n;
      prefs.g = $<HTMLInputElement>('#gf', this.root).checked ? 'f' : 'm';
      savePrefs();
      return true;
    };

    if (this.o.gate) {
      on($('#who', this.root), 'submit', e => {
        e.preventDefault();
        if (saveWho()) this.o.onDone();
      }, this.dis);
      return;
    }

    const pass = $<HTMLInputElement>('#pass', this.root);
    const remember = $<HTMLInputElement>('#remember', this.root);
    pass.value = prefs.pass;
    remember.checked = !!prefs.pass;

    this.root.querySelectorAll<HTMLButtonElement>('.forget').forEach(b =>
      on(b, 'click', () => {
        rooms.remove(b.dataset.code!);
        b.parentElement?.remove();
        if (!this.root.querySelector('.saved-row')) this.root.querySelector('.saved')?.remove();
        toast('اتشالت من الجهاز ده بس');
      }, this.dis)
    );

    this.root.querySelectorAll<HTMLAnchorElement>('.room-link').forEach(a =>
      on(a, 'click', e => {
        if (!saveWho()) e.preventDefault();
      }, this.dis)
    );

    on($('#who', this.root), 'submit', async e => {
      e.preventDefault();
      if (!saveWho()) return;
      if (!pass.value) {
        ($<HTMLDetailsElement>('.create', this.root)).open = true;
        pass.focus();
        toast('اكتب كلمة سر السينما');
        return;
      }
      const btn = $<HTMLButtonElement>('#create', this.root);
      btn.disabled = true;
      btn.textContent = 'بنجهز الأوضة…';
      const r = await api<{ code?: string; key?: string; error?: string }>('/api/rooms', { body: { pass: pass.value } });
      btn.disabled = false;
      btn.textContent = 'افتح أوضة جديدة';
      if (r.ok && r.data.code && r.data.key) {
        prefs.pass = remember.checked ? pass.value : '';
        savePrefs();
        rooms.touch(r.data.code, r.data.key);
        location.hash = `#/r/${r.data.code}/${r.data.key}`;
      } else if (r.status === 401) toast('كلمة السر غلط');
      else if (r.status === 0) toast('مش قادرين نوصل للسيرفر. اتأكد من النت.');
      else toast('السيرفر مش جاهز (' + (r.data.error || r.status) + ')');
    }, this.dis);

    on($('#joinBtn', this.root), 'click', () => {
      if (!saveWho()) return;
      const v = $<HTMLInputElement>('#invite', this.root).value.trim();
      const i = v.indexOf('#/r/');
      if (i < 0) return toast('ده مش لينك دعوة');
      location.hash = v.slice(i);
    }, this.dis);
  }

  private async health() {
    const r = await api<{ ok?: boolean; browser?: boolean; pass?: boolean }>('/api/health', { timeout: 8000 });
    const box = this.root.querySelector<HTMLElement>('#health');
    if (!box) return;
    if (!r.ok) {
      box.textContent = 'السيرفر مش بيرد دلوقتي. لو لسه رافع الموقع، استنى دقيقة.';
      box.hidden = false;
    } else if (!r.data.pass) {
      box.textContent = 'لسه مفيش CINEMA_PASS متحطة في إعدادات السيرفر.';
      box.hidden = false;
    }
  }
}
import { cleanName } from '@cinema/shared';
import { $, Disposer, api, on, prefs, rooms, savePrefs, toast } from '../lib/core';

interface Opts {
  gate: boolean;
  onDone(): void;
}

/** صفحة البداية: الاسم، وفتح أوضة جديدة، أو الرجوع لأوضتكم */
export class Landing {
  private dis = new Disposer();

  constructor(private root: HTMLElement, private o: Opts) {
    root.innerHTML = this.html();
    this.wire();
    if (!o.gate) this.health();
  }

  dispose() {
    this.dis.dispose();
  }

  private html() {
    const saved = rooms.list();
    return `
<main class="land">
  <section class="card">
    <svg class="bun" aria-hidden="true"><use href="#bunny"/></svg>
    <h1>سينما تعلوب وأرنوبة</h1>
    <p class="sub">نتفرج سوا في نفس اللحظة، ونتكلم واحنا بنتفرج.</p>
    <div class="warn" id="health" hidden></div>
    <form id="who" autocomplete="off" novalidate>
      <label class="l" for="name">اسمك</label>
      <input class="in" id="name" maxlength="24" required>
      <span class="l">أنا</span>
      <div class="seg" role="radiogroup">
        <input type="radio" name="g" id="gm" value="m"><label for="gm">ولد</label>
        <input type="radio" name="g" id="gf" value="f"><label for="gf">بنت</label>
      </div>
      ${
        this.o.gate
          ? `<button class="btn pri wide" type="submit" id="enter">ادخل الأوضة</button>`
          : `
      ${
        saved.length
          ? `<div class="saved"><span class="l">أوضكم</span>${saved
              .map(r => `<a class="btn wide room-link" href="#/r/${r.code}/${r.key}" data-code="${r.code}">ادخل الأوضة <code>${r.code}</code></a>`)
              .join('')}</div>`
          : ''
      }
      <details class="create" ${saved.length ? '' : 'open'}>
        <summary>افتح أوضة جديدة</summary>
        <label class="l" for="pass">كلمة سر السينما</label>
        <input class="in" id="pass" type="password" dir="ltr" autocomplete="current-password">
        <label class="chk"><input type="checkbox" id="remember"> افتكرها على الجهاز ده</label>
        <button class="btn pri wide" type="submit" id="create">افتح أوضة جديدة</button>
      </details>
      <div class="join">
        <label class="l" for="invite">أو الصق لينك الدعوة</label>
        <div class="row"><input class="in" id="invite" dir="ltr" placeholder="https://…#/r/…"><button class="btn" type="button" id="joinBtn">ادخل</button></div>
      </div>`
      }
    </form>
  </section>
</main>`;
  }

  private wire() {
    const name = $<HTMLInputElement>('#name', this.root);
    name.value = prefs.name || (prefs.g === 'f' ? 'أرنوبة' : 'تعلوب');
    ($<HTMLInputElement>(prefs.g === 'f' ? '#gf' : '#gm', this.root)).checked = true;
    for (const id of ['#gm', '#gf']) {
      on($(id, this.root), 'change', () => {
        const n = name.value.trim();
        if (!n || n === 'تعلوب' || n === 'أرنوبة') name.value = $<HTMLInputElement>('#gf', this.root).checked ? 'أرنوبة' : 'تعلوب';
      }, this.dis);
    }

    const saveWho = (): boolean => {
      const n = cleanName(name.value);
      if (!n) {
        name.focus();
        toast('اكتب اسمك الأول');
        return false;
      }
      prefs.name = n;
      prefs.g = $<HTMLInputElement>('#gf', this.root).checked ? 'f' : 'm';
      savePrefs();
      return true;
    };

    if (this.o.gate) {
      on($('#who', this.root), 'submit', e => {
        e.preventDefault();
        if (saveWho()) this.o.onDone();
      }, this.dis);
      return;
    }

    const pass = $<HTMLInputElement>('#pass', this.root);
    const remember = $<HTMLInputElement>('#remember', this.root);
    pass.value = prefs.pass;
    remember.checked = !!prefs.pass;

    this.root.querySelectorAll<HTMLAnchorElement>('.room-link').forEach(a =>
      on(a, 'click', e => {
        if (!saveWho()) e.preventDefault();
      }, this.dis)
    );

    on($('#who', this.root), 'submit', async e => {
      e.preventDefault();
      if (!saveWho()) return;
      if (!pass.value) {
        ($<HTMLDetailsElement>('.create', this.root)).open = true;
        pass.focus();
        toast('اكتب كلمة سر السينما');
        return;
      }
      const btn = $<HTMLButtonElement>('#create', this.root);
      btn.disabled = true;
      btn.textContent = 'بنجهز الأوضة…';
      const r = await api<{ code?: string; key?: string; error?: string }>('/api/rooms', { body: { pass: pass.value } });
      btn.disabled = false;
      btn.textContent = 'افتح أوضة جديدة';
      if (r.ok && r.data.code && r.data.key) {
        prefs.pass = remember.checked ? pass.value : '';
        savePrefs();
        rooms.touch(r.data.code, r.data.key);
        location.hash = `#/r/${r.data.code}/${r.data.key}`;
      } else if (r.status === 401) toast('كلمة السر غلط');
      else if (r.status === 0) toast('مش قادرين نوصل للسيرفر. اتأكد من النت.');
      else toast('السيرفر مش جاهز (' + (r.data.error || r.status) + ')');
    }, this.dis);

    on($('#joinBtn', this.root), 'click', () => {
      if (!saveWho()) return;
      const v = $<HTMLInputElement>('#invite', this.root).value.trim();
      const i = v.indexOf('#/r/');
      if (i < 0) return toast('ده مش لينك دعوة');
      location.hash = v.slice(i);
    }, this.dis);
  }

  private async health() {
    const r = await api<{ ok?: boolean; browser?: boolean; pass?: boolean }>('/api/health', { timeout: 8000 });
    const box = this.root.querySelector<HTMLElement>('#health');
    if (!box) return;
    if (!r.ok) {
      box.textContent = 'السيرفر مش بيرد دلوقتي. لو لسه رافع الموقع، استنى دقيقة.';
      box.hidden = false;
    } else if (!r.data.pass) {
      box.textContent = 'لسه مفيش CINEMA_PASS متحطة في إعدادات السيرفر.';
      box.hidden = false;
    }
  }
}
