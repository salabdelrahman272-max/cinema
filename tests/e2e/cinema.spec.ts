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

async function createRoom(page: Page, name: string): Promise<string> {
  await page.goto('/');
  await page.fill('#name', name);
  await page.click('label[for=gm]');
  await page.fill('#pass', 'love');
  await page.click('#create');
  await page.waitForURL(/#\/r\//);
  await expect(page.locator('#stTxt')).toHaveText('متصلين');
  return page.url();
}

async function join(page: Page, link: string, name: string) {
  await page.goto(link);
  await page.fill('#name', name);
  await page.click('label[for=gf]');
  await page.click('#enter');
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

test('wrong password is rejected', async ({ browser }) => {
  const { page } = await user(browser);
  await page.goto('/');
  await page.fill('#name', 'تعلوب');
  await page.fill('#pass', 'wrong');
  await page.click('#create');
  await expect(page.locator('#toast')).toContainText('كلمة السر غلط');
});

test('invalid invite link shows a clear message', async ({ browser }) => {
  const { page } = await user(browser);
  await page.goto('/#/r/ABCDEFGH/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await page.fill('#name', 'تعلوب');
  await page.click('#enter');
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

test('deleting a room wipes it for everyone and kills the link', async ({ browser, request }) => {
  const { a, b, link } = await pair(browser);
  await a.page.fill('#chatIn', 'سر');
  await a.page.press('#chatIn', 'Enter');
  await expect(b.page.locator('.msg.them .body').last()).toHaveText('سر');

  const [, , code, key] = new URL(link).hash.split('/');
  // من غير المفتاح محدش يقدر يمسح ولا يدخل
  expect((await request.post(`/api/rooms/${code}/delete`, { data: { k: 'x'.repeat(32), uid: 'nobody' } })).status()).toBe(403);
  expect((await request.get(`/api/rooms/${code}/check?k=${'y'.repeat(32)}`)).ok()).toBe(false);

  await a.page.click('#setBtn');
  await a.page.click('#delRoom');
  await expect(a.page.locator('#delRoom')).toContainText('متأكد');
  await a.page.click('#delRoom');
  await a.page.waitForURL(u => !u.hash.includes('/r/'));
  expect(await a.page.evaluate(() => localStorage.getItem('cinema.rooms'))).not.toContain(code);

  await expect(b.page.locator('#blocker')).toBeVisible();
  await expect(b.page.locator('#blockerTxt')).toContainText('اتمسحت');
  expect(await b.page.evaluate(() => localStorage.getItem('cinema.rooms') ?? '')).not.toContain(code);

  // اللينك القديم نفسه بقى ميت، حتى بالمفتاح الصح
  expect((await request.get(`/api/rooms/${code}/check?k=${key}`)).ok()).toBe(false);
  const c = await user(browser);
  await c.page.goto(link);
  await c.page.fill('#name', 'حد');
  await c.page.click('#enter');
  await expect(c.page.locator('#blocker')).toBeVisible({ timeout: 30_000 });
});

test('the saved-rooms list can forget a room on this device', async ({ browser }) => {
  const { page } = await user(browser);
  const link = await createRoom(page, 'تعلوب');
  const code = new URL(link).hash.split('/')[2];
  await page.goto('/');
  await expect(page.locator(`.room-link[data-code="${code}"]`)).toBeVisible();
  await page.click(`.forget[data-code="${code}"]`);
  await expect(page.locator(`.room-link[data-code="${code}"]`)).toHaveCount(0);
  await page.reload();
  await expect(page.locator(`.room-link[data-code="${code}"]`)).toHaveCount(0);
});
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

async function createRoom(page: Page, name: string): Promise<string> {
  await page.goto('/');
  await page.fill('#name', name);
  await page.click('label[for=gm]');
  await page.fill('#pass', 'love');
  await page.click('#create');
  await page.waitForURL(/#\/r\//);
  await expect(page.locator('#stTxt')).toHaveText('متصلين');
  return page.url();
}

async function join(page: Page, link: string, name: string) {
  await page.goto(link);
  await page.fill('#name', name);
  await page.click('label[for=gf]');
  await page.click('#enter');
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

test('wrong password is rejected', async ({ browser }) => {
  const { page } = await user(browser);
  await page.goto('/');
  await page.fill('#name', 'تعلوب');
  await page.fill('#pass', 'wrong');
  await page.click('#create');
  await expect(page.locator('#toast')).toContainText('كلمة السر غلط');
});

test('invalid invite link shows a clear message', async ({ browser }) => {
  const { page } = await user(browser);
  await page.goto('/#/r/ABCDEFGH/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await page.fill('#name', 'تعلوب');
  await page.click('#enter');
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
