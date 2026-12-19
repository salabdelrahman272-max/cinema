import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const FAKE_SDK = fs.readFileSync(path.join(__dirname, 'fake-hyperbeam-sdk.js'), 'utf8');
const VIDEO = 'http://127.0.0.1:8081/v.mp4';

/** شير وهمي: كانفاس متحرك + صوت، بدل اختيار الشاشة */
const FAKE_DISPLAY = `
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 360;
    const x = c.getContext('2d'); let i = 0;
    setInterval(() => { x.fillStyle = 'hsl(' + (i++ * 7 % 360) + ',70%,50%)'; x.fillRect(0, 0, 640, 360); }, 33);
    const s = c.captureStream(30);
    const ac = new AudioContext(); const o = ac.createOscillator(); const d = ac.createMediaStreamDestination(); o.connect(d); o.start();
    d.stream.getAudioTracks().forEach(t => s.addTrack(t));
    return s;
  };`;

async function user(browser: Browser): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext();
  await ctx.addInitScript(FAKE_DISPLAY);
  await ctx.route('**/assets/web-*.js', r => r.fulfill({ status: 200, contentType: 'application/javascript', body: FAKE_SDK }));
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('[timing] PAGE ERROR', e.message));
  return { ctx, page };
}

let seq = 0;
/** حساب جديد لكل مستخدم في الاختبار */
async function signup(page: Page, name: string, g: 'm' | 'f' = 'm', path = '/'): Promise<string> {
  const email = `u${Date.now()}${++seq}@test.dev`;
  await page.goto(path);
  await page.click('label[for=mSignup]');
  await page.fill('#name', name);
  await page.click(g === 'f' ? 'label[for=gf]' : 'label[for=gm]');
  await page.fill('#email', email);
  await page.fill('#password', 'secret-pass-1');
  await page.click('#authBtn');
  return email;
}

async function createRoom(page: Page, name: string): Promise<string> {
  await signup(page, name, 'm');
  await page.fill('#title', 'سهرة');
  await page.click('#create');
  await page.waitForURL(/#\/r\//);
  await expect(page.locator('#stTxt')).toHaveText('متصلين');
  return page.url();
}

/** بيفتح لينك الدعوة وهو مش داخل، يعمل حساب، ويكمل على الأوضة */
async function join(page: Page, link: string, name: string) {
  await signup(page, name, 'f', link);
  await expect(page.locator('#stTxt')).toHaveText('متصلين');
}

const vtime = (p: Page) =>
  p.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('#playerHost video');
    return v ? { t: v.currentTime, paused: v.paused, rs: v.readyState } : null;
  });

async function pair(browser: Browser) {
  const a = await user(browser);
  const b = await user(browser);
  const link = await createRoom(a.page, 'تعلوب');
  await join(b.page, link, 'أرنوبة');
  await expect(a.page.locator('#pName')).toHaveText('أرنوبة');
  await expect(b.page.locator('#pName')).toHaveText('تعلوب');
  return { a, b, link };
}

test('accounts: wrong login is rejected, sign out and back in', async ({ browser }) => {
  const { page } = await user(browser);
  const email = await signup(page, 'تعلوب');
  await expect(page.locator('.who-bar')).toContainText('تعلوب');
  await page.click('#logout');
  await expect(page.locator('#authForm')).toBeVisible();
  await page.fill('#email', email);
  await page.fill('#password', 'wrong-password');
  await page.click('#authBtn');
  await expect(page.locator('#toast')).toContainText('غلط');
  await page.fill('#password', 'secret-pass-1');
  await page.click('#authBtn');
  await expect(page.locator('.who-bar')).toContainText('تعلوب');
  // نفس الإيميل مينفعش يتسجل مرتين
  const other = await user(browser);
  await other.page.goto('/');
  await other.page.click('label[for=mSignup]');
  await other.page.fill('#name', 'حد');
  await other.page.fill('#email', email);
  await other.page.fill('#password', 'another-pass-1');
  await other.page.click('#authBtn');
  await expect(other.page.locator('#toast')).toContainText('عليه حساب');
});

test('the API refuses everything without an account', async ({ request }) => {
  expect((await request.post('/api/rooms', { data: { title: 'x' } })).status()).toBe(401);
  expect((await request.get('/api/rooms')).status()).toBe(401);
  expect((await request.get('/api/rooms/ABCDEFGH/check?k=' + 'a'.repeat(32))).status()).toBe(401);
});

test('invalid invite link shows a clear message', async ({ browser }) => {
  const { page } = await user(browser);
  await signup(page, 'تعلوب', 'm', '/#/r/ABCDEFGH/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await expect(page.locator('#blocker')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#blockerTxt')).toContainText('مش صالح');
});

test('presence, chat both ways, typing, reactions', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await a.page.fill('#chatIn', 'بحبك يا أرنوبة');
  await a.page.press('#chatIn', 'Enter');
  await expect(b.page.locator('.msg.them .body').last()).toHaveText('بحبك يا أرنوبة');
  await expect(a.page.locator('.msg.me .st').last()).toHaveText('✓');

  await b.page.type('#chatIn', 'وانا');
  await expect(a.page.locator('#typing')).toContainText('بتكتب');
  await b.page.press('#chatIn', 'Enter');
  await expect(a.page.locator('.msg.them .body').last()).toHaveText('وانا');

  await a.page.click('.rx[data-e="❤️"]');
  await expect(b.page.locator('#fx .fl')).toHaveCount(1);
});

test('chat sent while offline is delivered when the network returns', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await b.ctx.setOffline(true);
  await b.page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await b.page.fill('#chatIn', 'رسالة وانا من غير نت');
  await b.page.press('#chatIn', 'Enter');
  await expect(b.page.locator('.msg.me.pending')).toHaveCount(1);
  await a.page.waitForTimeout(1500);
  await expect(a.page.locator('.msg.them')).toHaveCount(0);
  await b.ctx.setOffline(false);
  await b.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(a.page.locator('.msg.them .body').last()).toHaveText('رسالة وانا من غير نت', { timeout: 30_000 });
  await expect(b.page.locator('.msg.me.pending')).toHaveCount(0);
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين');
  // ومفيش تكرار
  await a.page.waitForTimeout(1500);
  await expect(a.page.locator('.msg.them')).toHaveCount(1);
});

test('synced video: play, pause, seek, drift and rejoin', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await a.page.fill('#urlIn', VIDEO);
  await a.page.press('#urlIn', 'Enter');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'media');
  await expect.poll(async () => (await vtime(b.page))?.rs ?? 0).toBeGreaterThan(0);

  await a.page.evaluate(() => document.querySelector<HTMLVideoElement>('#playerHost video')!.play());
  await a.page.waitForTimeout(3000);
  let ta = (await vtime(a.page))!, tb = (await vtime(b.page))!;
  console.log('[timing] play', ta, tb);
  expect(tb.paused).toBe(false);
  expect(Math.abs(ta.t - tb.t)).toBeLessThan(0.2);

  await a.page.evaluate(() => document.querySelector<HTMLVideoElement>('#playerHost video')!.pause());
  await a.page.waitForTimeout(1200);
  ta = (await vtime(a.page))!;
  tb = (await vtime(b.page))!;
  console.log('[timing] pause', ta, tb);
  expect(tb.paused).toBe(true);
  expect(Math.abs(ta.t - tb.t)).toBeLessThan(0.35);

  await b.page.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('#playerHost video')!;
    v.currentTime = 30;
    v.play();
  });
  await b.page.waitForTimeout(3000);
  ta = (await vtime(a.page))!;
  tb = (await vtime(b.page))!;
  console.log('[timing] seek by b', ta, tb);
  expect(ta.t).toBeGreaterThan(30);
  expect(Math.abs(ta.t - tb.t)).toBeLessThan(0.2);

  // نعمل تأخير مقصود 1.2 ثانية عند تعلوب ونشوفه يتصلح لوحده
  await a.page.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('#playerHost video')!;
    v.currentTime -= 1.2;
  });
  await a.page.waitForTimeout(200);
  await b.page.waitForTimeout(6000);
  ta = (await vtime(a.page))!;
  tb = (await vtime(b.page))!;
  console.log('[timing] after drift', ta, tb);
  expect(Math.abs(ta.t - tb.t)).toBeLessThan(0.2);

  // أرنوبة تعمل ريفريش وترجع لنفس اللحظة
  await b.page.reload();
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين');
  await expect.poll(async () => (await vtime(b.page))?.paused === false, { timeout: 20_000 }).toBe(true);
  await b.page.waitForTimeout(2500);
  ta = (await vtime(a.page))!;
  tb = (await vtime(b.page))!;
  console.log('[timing] after reload', ta, tb);
  expect(Math.abs(ta.t - tb.t)).toBeLessThan(0.3);
});

test('joining later picks up the exact moment from the server', async ({ browser }) => {
  const a = await user(browser);
  const link = await createRoom(a.page, 'تعلوب');
  await a.page.fill('#urlIn', VIDEO);
  await a.page.press('#urlIn', 'Enter');
  await expect.poll(async () => (await vtime(a.page))?.rs ?? 0).toBeGreaterThan(0);
  await a.page.evaluate(() => document.querySelector<HTMLVideoElement>('#playerHost video')!.play());
  await a.page.waitForTimeout(5000);
  const b = await user(browser);
  await join(b.page, link, 'أرنوبة');
  await expect.poll(async () => (await vtime(b.page))?.paused === false, { timeout: 20_000 }).toBe(true);
  await b.page.waitForTimeout(2500);
  const ta = (await vtime(a.page))!, tb = (await vtime(b.page))!;
  console.log('[timing] late join', ta, tb);
  expect(ta.t).toBeGreaterThan(6);
  expect(Math.abs(ta.t - tb.t)).toBeLessThan(0.3);
});

test('screen share reaches the partner with audio, and stops cleanly', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await a.page.click('#shareBtn');
  await expect(a.page.locator('#stage')).toHaveAttribute('data-view', 'share');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'share');
  await expect
    .poll(() => b.page.evaluate(() => document.querySelector<HTMLVideoElement>('#shareVideo')!.videoWidth), { timeout: 20_000 })
    .toBeGreaterThan(0);
  const tracks = await b.page.evaluate(() => {
    const s = document.querySelector<HTMLVideoElement>('#shareVideo')!.srcObject as MediaStream;
    return { a: s.getAudioTracks().length, v: s.getVideoTracks().length };
  });
  expect(tracks).toEqual({ a: 1, v: 1 });
  // اللي بيشيّر يشوف الجودة اللي واصلة فعلاً
  await expect(a.page.locator('#badge')).toContainText('fps', { timeout: 15_000 });
  const codec = await b.page.evaluate(async () => {
    const v = document.querySelector<HTMLVideoElement>('#shareVideo')!;
    return v.videoHeight;
  });
  console.log('[share] badge', await a.page.locator('#badge').textContent(), 'h', codec);

  // أرنوبة تعمل ريفريش أثناء الشير وترجع تشوفه
  await b.page.reload();
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين');
  await expect
    .poll(() => b.page.evaluate(() => document.querySelector<HTMLVideoElement>('#shareVideo')!.videoWidth), { timeout: 25_000 })
    .toBeGreaterThan(0);

  await a.page.click('#stopShareBtn');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'idle');
  await expect(a.page.locator('#stage')).toHaveAttribute('data-view', 'idle');
});

test('someone who joins after the share started sees it, even when their requests arrive twice', async ({ browser }) => {
  const a = await user(browser);
  const b = await user(browser);
  const link = await createRoom(a.page, 'تعلوب');
  await a.page.click('#shareBtn');
  await expect(a.page.locator('#stage')).toHaveAttribute('data-view', 'share');

  // كل طلب شير من أرنوبة بيوصل مرتين، زي ما بيحصل لما النت يرجع أو التايمر يطلب تاني
  await b.page.routeWebSocket(/\/api\/rooms\/[^/]+\/ws/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(m => {
      server.send(m);
      if (typeof m === 'string' && m.includes('"want"')) server.send(m);
    });
  });
  await join(b.page, link, 'أرنوبة');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'share');
  const width = () => b.page.evaluate(() => document.querySelector<HTMLVideoElement>('#shareVideo')!.videoWidth);
  await expect.poll(width, { timeout: 20_000 }).toBeGreaterThan(0);

  // يفضل شغال ومفيش إعادة اتصال كل شوية
  await b.page.waitForTimeout(9000);
  expect(await width()).toBeGreaterThan(0);
  // ممكن يطلب دوسة للصوت، بس مش رسالة إن الشير فشل
  await expect(b.page.locator('#tap')).not.toContainText('نجرب تاني');
});

/** بيطبع رسايل الأوضة المهمة عشان لو اختبار وقع نعرف مين بعت إيه */
function logFrames(page: Page, who: string) {
  page.on('websocket', ws => {
    const show = (dir: string) => (f: { payload: string | Buffer }) => {
      const t = String(f.payload);
      if (/"t":"(share|focus|browser|media|welcome)"/.test(t)) console.log(`[frames] ${who} ${dir} ${t.slice(0, 160)}`);
    };
    ws.on('framesent', show('>'));
    ws.on('framereceived', show('<'));
  });
}

for (const before of ['browser', 'media'] as const) {
  test(`screen share shows for the partner while the ${before} is open, even when the sharer switches tabs`, async ({ browser }) => {
    const a = await user(browser);
    const b = await user(browser);
    logFrames(a.page, 'A');
    logFrames(b.page, 'B');
    const link = await createRoom(a.page, 'تعلوب');
    await join(b.page, link, 'أرنوبة');
    if (before === 'browser') await a.page.click('#hbBtn');
    else {
      await a.page.fill('#urlIn', VIDEO);
      await a.page.press('#urlIn', 'Enter');
    }
    await expect(a.page.locator('#stage')).toHaveAttribute('data-view', before);
    await expect(b.page.locator('#stage')).toHaveAttribute('data-view', before);

    await a.page.click('#shareBtn');
    // Chrome بيروح للتاب اللي اتشيّرت، فتاب الموقع بيبقى في الخلفية
    const other = await a.ctx.newPage();
    await other.bringToFront();

    await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'share');
    const width = () => b.page.evaluate(() => document.querySelector<HTMLVideoElement>('#shareVideo')!.videoWidth);
    await expect.poll(width, { timeout: 20_000 }).toBeGreaterThan(0);
    await b.page.waitForTimeout(8000);
    await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'share');
    await expect(a.page.locator('#stage')).toHaveAttribute('data-view', 'share');
    await expect(a.page.locator('#shareBtn')).toHaveText('وقّف الشير');
    expect(await width()).toBeGreaterThan(0);
  });
}

/** شبكة قافلة الاتصال المباشر: WebRTC مايلاقيش طريق خالص (زي موبايل ورا CGNAT من غير TURN) */
const NO_DIRECT = `
  const Orig = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Orig {
    constructor(c, ...r) { super({ ...(c || {}), iceTransportPolicy: 'relay', iceServers: [] }, ...r); }
  };`;

const shareState = (p: Page) =>
  p.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('#shareVideo')!;
    return { w: v.videoWidth, t: v.currentTime, blob: (v.getAttribute('src') || '').startsWith('blob:') };
  });

test('screen share comes through the server when the direct connection cannot open', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await b.ctx.addInitScript(NO_DIRECT);
  await b.page.reload();
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين');
  await a.page.click('#shareBtn');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'share');
  await expect(b.page.locator('#wait')).toContainText('بنوصّل شير');
  await expect.poll(async () => (await shareState(b.page)).w, { timeout: 45_000 }).toBeGreaterThan(0);
  const s1 = await shareState(b.page);
  expect(s1.blob).toBe(true);
  await expect(b.page.locator('#wait')).toBeHidden();
  await expect(a.page.locator('#badge')).toContainText('عن طريق السيرفر');
  // الصورة شغالة فعلاً مش واقفة
  await expect.poll(async () => (await shareState(b.page)).t, { timeout: 10_000 }).toBeGreaterThan(s1.t + 1);

  await a.page.click('#stopShareBtn');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'idle');
});

test('server share starts right away when forced, and survives a refresh', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await b.page.evaluate(() => localStorage.setItem('cinema.shareRelay', '1'));
  await b.page.reload();
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين');
  await a.page.click('#shareBtn');
  await expect.poll(async () => (await shareState(b.page)).w, { timeout: 20_000 }).toBeGreaterThan(0);
  expect((await shareState(b.page)).blob).toBe(true);
  await b.page.reload();
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين');
  await expect.poll(async () => (await shareState(b.page)).w, { timeout: 20_000 }).toBeGreaterThan(0);
  const t = (await shareState(b.page)).t;
  await expect.poll(async () => (await shareState(b.page)).t, { timeout: 10_000 }).toBeGreaterThan(t + 1);
});

/** بيعد مرات وقوف الصورة عند المتفرج وبيقيس قد إيه الفيديو مشي في المدة دي */
async function smoothness(p: Page, ms: number) {
  await p.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('#shareVideo')!;
    (window as unknown as { __stalls: number }).__stalls = 0;
    v.addEventListener('waiting', () => (window as unknown as { __stalls: number }).__stalls++);
  });
  const t0 = (await shareState(p)).t;
  await p.waitForTimeout(ms);
  return p.evaluate(t0 => {
    const v = document.querySelector<HTMLVideoElement>('#shareVideo')!;
    const end = v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
    return { moved: v.currentTime - t0, stalls: (window as unknown as { __stalls: number }).__stalls, lag: end - v.currentTime };
  }, t0);
}

test('server share plays smoothly close to live', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await b.page.evaluate(() => localStorage.setItem('cinema.shareRelay', '1'));
  await b.page.reload();
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين');
  await a.page.click('#shareBtn');
  await expect.poll(async () => (await shareState(b.page)).w, { timeout: 20_000 }).toBeGreaterThan(0);
  const r = await smoothness(b.page, 12_000);
  console.log('[relay] smooth', JSON.stringify(r));
  expect(r.moved).toBeGreaterThan(10.5);
  expect(r.stalls).toBeLessThanOrEqual(1);
  expect(r.lag).toBeLessThan(3);
});

test('server share lowers its quality when the watcher has slow internet, and keeps playing', async ({ browser }) => {
  const { a, b } = await pair(browser);
  // نت أرنوبة بطيء: كل اللي جاي من السيرفر بيعدي بحوالي 1 ميجابت بس
  await b.page.routeWebSocket(/\/api\/rooms\/[^/]+\/ws/, ws => {
    const server = ws.connectToServer();
    const q: (string | Buffer)[] = [];
    let budget = 0;
    ws.onMessage(m => server.send(m));
    server.onMessage(m => q.push(m));
    const t = setInterval(() => {
      budget = Math.min(budget + 6000, 24_000);
      while (q.length && budget > 0) {
        const m = q.shift()!;
        if (typeof m !== 'string') budget -= m.length;
        ws.send(m);
      }
    }, 50);
    ws.onClose(() => clearInterval(t));
    server.onClose(() => clearInterval(t));
  });
  await b.page.evaluate(() => localStorage.setItem('cinema.shareRelay', '1'));
  await b.page.reload();
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين');
  // صورة مليانة تفاصيل وبتتحرك (زي لقطة فيلم فيها كاميرا ماشية)، مش لون واحد
  await a.page.evaluate(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const tex = document.createElement('canvas');
      tex.width = 320;
      tex.height = 180;
      const tx = tex.getContext('2d')!;
      const img = tx.createImageData(320, 180);
      const u = new Uint32Array(img.data.buffer);
      for (let i = 0; i < u.length; i += 16384) crypto.getRandomValues(u.subarray(i, i + 16384));
      for (let i = 0; i < u.length; i++) u[i] |= 0xff000000;
      tx.putImageData(img, 0, 0);
      const c = document.createElement('canvas');
      c.width = 960;
      c.height = 540;
      const x = c.getContext('2d')!;
      let f = 0;
      setInterval(() => {
        f++;
        const o = (f * 6) % 960;
        x.drawImage(tex, -o, 0, 960, 540);
        x.drawImage(tex, 960 - o, 0, 960, 540);
        x.fillStyle = `hsl(${(f * 5) % 360},80%,50%)`;
        x.beginPath();
        x.arc(480 + 300 * Math.sin(f / 15), 270 + 150 * Math.cos(f / 11), 60, 0, 7);
        x.fill();
      }, 40);
      return c.captureStream(25);
    };
  });
  await a.page.click('#shareBtn');
  const stats = () => a.page.evaluate(() => JSON.stringify((globalThis as { __relay?: unknown }).__relay));
  const rx = () => b.page.evaluate(() => JSON.stringify((globalThis as { __relayRx?: unknown }).__relayRx));
  await expect
    .poll(
      async () => {
        console.log('[relay] start', await stats(), await rx());
        return (await shareState(b.page)).w;
      },
      { timeout: 30_000, intervals: [2000] },
    )
    .toBeGreaterThan(0);
  for (let i = 0; i < 6; i++) {
    await a.page.waitForTimeout(2500);
    console.log('[relay] stats', await stats());
  }
  await expect(a.page.locator('#badge')).not.toContainText('720p', { timeout: 20_000 });
  console.log('[relay] badge', await a.page.locator('#badge').textContent());
  await b.page.waitForTimeout(5000);
  const r = await smoothness(b.page, 12_000);
  console.log('[relay] slow', JSON.stringify(r), await a.page.locator('#badge').textContent());
  expect(r.moved).toBeGreaterThan(8);
});

test('shared browser: both join the same session, navigate, and close', async ({ browser, request }) => {
  const { a, b } = await pair(browser);
  await a.page.click('#hbBtn');
  await expect(a.page.locator('#stage')).toHaveAttribute('data-view', 'browser');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'browser');
  const ua = await a.page.locator('.fake-hb').getAttribute('data-url');
  const ub = await b.page.locator('.fake-hb').getAttribute('data-url');
  expect(ua).toBeTruthy();
  expect(ua).toBe(ub);
  expect(await b.page.evaluate(() => (window as any).__hb.opts)).toMatchObject({ dk: false, smooth: true });
  await expect(a.page.locator('#badge')).toContainText('37ms');

  await b.page.fill('#urlIn', 'shahid.mbc.net');
  await b.page.press('#urlIn', 'Enter');
  await expect.poll(() => b.page.evaluate(() => (window as any).__hb.navs)).toEqual(['https://shahid.mbc.net']);

  // فتح تاني مايعملش جلسة جديدة
  await b.page.reload();
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'browser');
  expect(await b.page.locator('.fake-hb').getAttribute('data-url')).toBe(ua);

  // فيديو يوتيوب/لينك من غير مايقفل المتصفح، وبعدين نرجع له
  await a.page.click('#closeBrowserBtn');
  await expect(a.page.locator('#stage')).toHaveAttribute('data-view', 'idle');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'idle');
  const log: string[] = await (await request.get('http://127.0.0.1:9100/__log')).json();
  expect(log.some(l => l.startsWith('DELETE /v0/vm/'))).toBe(true);
});

test('browser session that died is detected and cleared', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await a.page.click('#hbBtn');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'browser');
  const sid = (await a.page.locator('.fake-hb').getAttribute('data-url'))!.split('/')[3].split('?')[0];
  await fetch('http://127.0.0.1:9100/v0/vm/' + sid, { method: 'DELETE', headers: { Authorization: 'Bearer test' } });
  await a.page.evaluate(() => (window as any).__hbDisconnect('request'));
  await expect(a.page.locator('#stage')).toHaveAttribute('data-view', 'idle');
  await expect(b.page.locator('#stage')).toHaveAttribute('data-view', 'idle');
});

test('the same person opening a second tab takes over cleanly', async ({ browser }) => {
  const { a, link } = await pair(browser);
  const tab2 = await a.ctx.newPage();
  await tab2.goto(link);
  await expect(tab2.locator('#stTxt')).toHaveText('متصلين');
  await expect(a.page.locator('#blocker')).toBeVisible();
});

test('network drop in the middle of a movie recovers and re-syncs by itself', async ({ browser }) => {
  const { a, b } = await pair(browser);
  await a.page.fill('#urlIn', VIDEO);
  await a.page.press('#urlIn', 'Enter');
  await expect.poll(async () => (await vtime(b.page))?.rs ?? 0).toBeGreaterThan(0);
  await a.page.evaluate(() => document.querySelector<HTMLVideoElement>('#playerHost video')!.play());
  await b.page.waitForTimeout(2000);
  await b.ctx.setOffline(true);
  await expect(b.page.locator('#stTxt')).not.toHaveText('متصلين', { timeout: 30_000 });
  // تعلوب يقدّم والنت عند أرنوبة قاطع
  await a.page.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('#playerHost video')!;
    v.currentTime = 25;
  });
  await a.page.waitForTimeout(1500);
  await b.ctx.setOffline(false);
  await b.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(b.page.locator('#stTxt')).toHaveText('متصلين', { timeout: 30_000 });
  await b.page.waitForTimeout(3000);
  const ta = (await vtime(a.page))!, tb = (await vtime(b.page))!;
  console.log('[timing] after network drop', ta, tb);
  expect(ta.t).toBeGreaterThan(25);
  expect(Math.abs(ta.t - tb.t)).toBeLessThan(0.3);
});

test('stays in sync while one side has a slow 4 Mbps download', async ({ browser }) => {
  const { a, b } = await pair(browser);
  const cdp = await b.ctx.newCDPSession(b.page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 250, downloadThroughput: 4_000_000 / 8, uploadThroughput: 1_000_000 / 8 });
  await a.page.fill('#urlIn', VIDEO);
  await a.page.press('#urlIn', 'Enter');
  await expect.poll(async () => (await vtime(b.page))?.rs ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
  await b.page.waitForTimeout(2000); // عينات الساعة
  await a.page.evaluate(() => document.querySelector<HTMLVideoElement>('#playerHost video')!.play());
  await b.page.waitForTimeout(6000);
  const ta = (await vtime(a.page))!, tb = (await vtime(b.page))!;
  console.log('[timing] slow network', ta, tb, 'rtt label:', await b.page.locator('#lat').textContent());
  expect(tb.paused).toBe(false);
  expect(Math.abs(ta.t - tb.t)).toBeLessThan(0.25);
});

test('room list follows the account to any device, and only the owner can delete', async ({ browser, request }) => {
  const { a, b, link } = await pair(browser);
  await a.page.fill('#chatIn', 'سر');
  await a.page.press('#chatIn', 'Enter');
  await expect(b.page.locator('.msg.them .body').last()).toHaveText('سر');
  const [, , code, key] = new URL(link).hash.split('/');

  // المعزوم مش شايف زرار المسح، والسيرفر رافض لو حاول
  await b.page.click('#setBtn');
  await expect(b.page.locator('#delWrap')).toBeHidden();
  await b.page.keyboard.press('Escape');
  const st = await b.page.evaluate(
    async ([c, k]) => (await fetch(`/api/rooms/${c}/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ k }) })).status,
    [code, key]
  );
  expect(st).toBe(403);

  // نفس الحساب من "جهاز" تاني بيلاقي نفس الأوض
  const bEmail = await b.page.evaluate(async () => (await (await fetch('/api/me')).json()).user.email);
  const d2 = await user(browser);
  await d2.page.goto('/');
  await d2.page.fill('#email', bEmail);
  await d2.page.fill('#password', 'secret-pass-1');
  await d2.page.click('#authBtn');
  await expect(d2.page.locator(`.room-link[data-code="${code}"]`)).toContainText('سهرة');

  // صاحب الأوضة يمسحها
  await a.page.click('#setBtn');
  await a.page.click('#delRoom');
  await expect(a.page.locator('#delRoom')).toContainText('متأكد');
  await a.page.click('#delRoom');
  await a.page.waitForURL(u => !u.hash.includes('/r/'));
  await expect(a.page.locator(`.room-link[data-code="${code}"]`)).toHaveCount(0);

  await expect(b.page.locator('#blocker')).toBeVisible();
  await expect(b.page.locator('#blockerTxt')).toContainText('اتمسحت');
  await d2.page.reload();
  await expect(d2.page.locator('.who-bar')).toBeVisible();
  await expect(d2.page.locator(`.room-link[data-code="${code}"]`)).toHaveCount(0);

  // اللينك القديم بقى ميت، حتى بالمفتاح الصح
  expect(await d2.page.evaluate(async ([c, k]) => (await fetch(`/api/rooms/${c}/check?k=${k}`)).status, [code, key])).toBe(403);
  expect((await request.get(`/api/rooms/${code}/check?k=${key}`)).status()).toBe(401);
});

test('a guest can take a room off their own list without deleting it', async ({ browser }) => {
  const { a, b, link } = await pair(browser);
  const code = new URL(link).hash.split('/')[2];
  await b.page.goto('/');
  await expect(b.page.locator(`.room-link[data-code="${code}"]`)).toBeVisible();
  await b.page.click(`.forget[data-code="${code}"]`);
  await expect(b.page.locator(`.room-link[data-code="${code}"]`)).toHaveCount(0);
  await b.page.reload();
  await expect(b.page.locator('.who-bar')).toBeVisible();
  await expect(b.page.locator(`.room-link[data-code="${code}"]`)).toHaveCount(0);
  // لسه موجودة عند صاحبها
  await a.page.goto('/');
  await expect(a.page.locator(`.room-link[data-code="${code}"]`)).toBeVisible();
});
