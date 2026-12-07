import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium } from 'playwright';
import jsQR from 'jsqr';
import { fixture } from './fixture.mjs';
const origin = 'http://127.0.0.1:4193',
  root = resolve('build/holm');
const publicWeb = {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const file = resolve(root, 'web', '.' + (path === '/' ? '/index.html' : path));
    if (!file.startsWith(root + '/web/')) return new Response(null, { status: 404 });
    try {
      return new Response(await readFile(file), {
        headers: {
          'Content-Type':
            {
              '.html': 'text/html',
              '.css': 'text/css',
              '.js': 'text/javascript',
              '.svg': 'image/svg+xml',
              '.png': 'image/png',
              '.txt': 'text/plain',
            }[extname(file)] || 'application/octet-stream',
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  },
};
async function shot(page, name) {
  if (process.env.SHAREDROP_QA) {
    await mkdir(process.env.SHAREDROP_QA, { recursive: true });
    await page.screenshot({ path: resolve(process.env.SHAREDROP_QA, name + '.png') });
  }
}
async function qrURL(page) {
  const data = await page.locator('.lw-p2p-qr svg').evaluate(async (svg) => {
    const src = new XMLSerializer().serializeToString(svg);
    const img = new Image();
    img.src = 'data:image/svg+xml,' + encodeURIComponent(src);
    await img.decode();
    const c = document.createElement('canvas');
    c.width = c.height = 360;
    const g = c.getContext('2d');
    g.fillStyle = 'white';
    g.fillRect(0, 0, 360, 360);
    g.drawImage(img, 0, 0, 360, 360);
    return Array.from(g.getImageData(0, 0, 360, 360).data);
  });
  const decoded = jsQR(Uint8ClampedArray.from(data), 360, 360);
  assert.ok(decoded, 'Rendered QR must be scannable');
  return new URL(decoded.data);
}
for (const [mode, memberA, memberB] of [
  ['guest-guest', false, false],
  ['guest-member', false, true],
  ['member-guest', true, false],
  ['member-member', true, true],
])
  test(
    `${mode}: confirmed pairing, refusal, byte-exact transfer and reconnection`,
    { timeout: 110000 },
    async () => {
      const room = await readFile(resolve(root, 'api/room.html'), 'utf8');
      const assets = {
        ...publicWeb,
        read: (n) => {
          assert.equal(n, 'room.html');
          return room;
        },
      };
      const f = fixture(),
        broker = new Map(),
        errors = [],
        remote = [],
        traffic = [];
      const browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      });
      try {
        async function device(owner, mobile, allowLogin) {
          const c = await browser.newContext({
            viewport: mobile ? { width: 375, height: 812 } : { width: 1280, height: 800 },
            hasTouch: mobile,
            isMobile: mobile,
            serviceWorkers: 'block',
          });
          let signed = false;
          await c.addInitScript(() => {
            window.testPCs = [];
            window.RTCPeerConnection = class extends RTCPeerConnection {
              constructor(cfg, ...rest) {
                super({ ...cfg, iceServers: [] }, ...rest);
                window.testPCs.push(this);
              }
            };
          });
          await c.routeWebSocket('**/*', (ws) => {
            assert.ok(signed, 'Guest must not use member realtime');
            assert.equal(new URL(ws.url()).pathname, '/_ws');
            let channel;
            ws.onMessage((raw) => {
              const m = JSON.parse(raw);
              if (m.type === 'subscribe' && signed && f.grants.get(m.channel) === owner) {
                channel = m.channel;
                broker.set(channel, ws);
                ws.send(JSON.stringify({ type: 'subscribed', channel }));
              }
            });
            ws.onClose(() => broker.delete(channel));
          });
          await c.route('**/*', async (r) => {
            const req = r.request(),
              u = new URL(req.url());
            if (u.origin !== origin) {
              remote.push(u.origin);
              return r.abort();
            }
            if (u.pathname === '/auth/login') {
              assert.ok(allowLogin, 'Guests must never go through login');
              const back = u.searchParams.get('redirect');
              assert.equal(back, '/');
              signed = true;
              return r.fulfill({
                contentType: 'text/html',
                body: '<a href="/">Finish fixture sign-in</a>',
              });
            }
            if (u.pathname === '/auth/account') {
              assert.equal(u.searchParams.get('redirect'), '/');
              return r.fulfill({ contentType: 'text/html', body: '<a href="/">Back to ShareDrop</a>' });
            }
            if (u.pathname === '/auth/logout') {
              assert.equal(req.method(), 'POST');
              assert.equal(f.ds.count('sddevices', { owner, ready: true }), 0);
              signed = false;
              return r.fulfill({ json: { ok: true } });
            }
            const request = new Request(u, {
              method: req.method(),
              headers: req.headers(),
              body: req.method() === 'POST' ? req.postData() : undefined,
            });
            if (u.pathname === '/api/device') {
              const body = req.postDataJSON();
              traffic.push(body.data?.t || body.type);
              assert.ok((req.postData()?.length || 0) <= 32768);
            }
            const staticRoot = u.pathname === '/' ? await publicWeb.fetch(request) : null;
            const response = staticRoot?.ok
              ? staticRoot
              : await f.handle(request, signed ? owner : null, assets);
            while (f.sent.length) {
              const e = f.sent.shift();
              broker
                .get(e.channel)
                ?.send(JSON.stringify({ type: 'message', channel: e.channel, data: e.event }));
            }
            await r.fulfill({
              status: response.status,
              headers: Object.fromEntries(response.headers),
              body: Buffer.from(await response.arrayBuffer()),
            });
          });
          const p = await c.newPage();
          p.setDefaultTimeout(14000);
          p.on('pageerror', (e) => errors.push(e.message));
          return p;
        }
        const a = await device('alice', false, memberA),
          b = await device('bob', true, memberB);
        const readyDevice = (p) => p.waitForFunction(() => window.lwP2p?.state().state === 'ready');
        const login = async (p) => {
          await p.getByRole('button', { name: 'Holm account' }).click();
          await p.getByRole('link', { name: 'Sign in', exact: true }).click();
          await p.getByRole('link', { name: 'Finish fixture sign-in' }).click();
          await readyDevice(p);
        };
        const pair = (p) => p.getByRole('button', { name: 'Connect with a code', exact: true }),
          code = async (p) => (await p.locator('.lw-p2p-code').innerText()).replace(/\s/g, '');
        await a.goto(origin);
        await a.getByRole('button', { name: 'Holm account' }).click();
        await a.getByRole('link', { name: 'Sign in', exact: true }).waitFor();
        await a.keyboard.press('Escape');
        await readyDevice(a);
        await b.goto(origin);
        await readyDevice(b);
        if (memberA) await login(a);
        if (memberB) await login(b);
        assert.equal(await a.locator('.lw-p2p-peer:visible').count(), 0);
        assert.equal(await b.locator('.lw-p2p-peer:visible').count(), 0);
        await pair(a).click();
        await a.locator('.lw-p2p-qr svg').waitFor();
        const url = await qrURL(a);
        assert.equal(url.origin, origin);
        assert.equal(url.pathname, '/');
        assert.equal(url.hash, '#pair=' + (await code(a)));
        await shot(a, mode + '-desktop-code');
        await b.goto(url.href);
        await readyDevice(b);
        await a.getByRole('button', { name: 'Not mine', exact: true }).click();
        assert.equal(await b.locator('.lw-p2p-peer:visible').count(), 0);
        await a.waitForFunction(
          (old) =>
            document.querySelector('.lw-p2p-code')?.textContent.replace(/\s/g, '') !== old &&
            /^\d{3} \d{3}$/.test(document.querySelector('.lw-p2p-code').textContent),
          url.hash.slice(6)
        );
        await pair(b).click();
        await b.getByRole('textbox', { name: '6-digit code' }).fill(await code(a));
        await b.getByRole('button', { name: 'Connect', exact: true }).click();
        await a.getByRole('button', { name: 'Link', exact: true }).click();
        const peer = (p) => p.locator('.lw-p2p-peer:visible').first();
        await Promise.all([peer(a).waitFor(), peer(b).waitFor()]);
        await b.waitForTimeout(1800);
        for (const page of [a, b]) {
          await page.locator('.lw-p2p-toast button').evaluateAll((els) => els.forEach((e) => e.click()));
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        }
        await shot(a, mode + '-desktop-linked');
        await shot(b, mode + '-phone-linked');
        const bytes = randomBytes(1024 * 1024 + 19),
          name = 'sample-original-image-4821.png';
        const offer = async (data) => {
          const select = a.waitForEvent('filechooser');
          await peer(a).click();
          await (await select).setFiles({ name, mimeType: 'application/octet-stream', buffer: data });
        };
        let downloads = 0;
        b.on('download', () => downloads++);
        await offer(Buffer.from('decline'));
        await b.getByRole('button', { name: 'Decline', exact: true }).click();
        await a.locator('.lw-p2p-card[data-state="declined"]').waitFor();
        assert.equal(downloads, 0);
        await offer(bytes);
        await b.getByRole('button', { name: 'Accept', exact: true }).waitFor();
        await shot(b, mode + '-phone-file-offer');
        await b.getByRole('button', { name: 'Accept', exact: true }).click();
        const ready = b.getByRole('link', { name: 'Save', exact: true });
        await ready.waitFor();
        const download = b.waitForEvent('download');
        await ready.click();
        const file = await download;
        assert.equal(file.suggestedFilename(), name);
        const received = await readFile(await file.path());
        assert.equal(
          createHash('sha256').update(received).digest('hex'),
          createHash('sha256').update(bytes).digest('hex')
        );
        assert.equal(received.length, bytes.length);
        assert.ok(traffic.includes('sdp') && traffic.includes('ice'));
        await b.reload();
        await peer(b).waitFor();
        await pair(b).click();
        await b.getByRole('button', { name: 'Forget', exact: true }).click();
        await a.waitForFunction(() => window.lwP2p.state().peers.length === 0);
        await b.getByRole('button', { name: 'Close', exact: true }).filter({ visible: true }).last().click();
        // Confirm via a newly decoded QR as well as the manual code already exercised.
        await pair(a).click();
        await a.locator('.lw-p2p-qr svg').waitFor();
        const freshQR = await qrURL(a);
        await b.goto(freshQR.href);
        await a.getByRole('button', { name: 'Link', exact: true }).click();
        await peer(b).waitFor();
        if (memberB) {
          await b.getByRole('button', { name: 'Holm account' }).click();
          await b.getByRole('link', { name: 'Account', exact: true }).click();
          await b.getByRole('link', { name: 'Back to ShareDrop' }).click();
          await peer(b).waitFor();
          await b.getByRole('button', { name: 'Holm account' }).click();
          await b.getByRole('button', { name: 'Sign out', exact: true }).click();
          await b.locator('body.sd-guest').waitFor();
          await readyDevice(b);
          assert.equal(await peer(b).count(), 0);
        }
        assert.deepEqual(remote, []);
        assert.deepEqual(errors, []);
        console.log(
          mode,
          'verified real WebRTC download:',
          received.length,
          'bytes; QR, code, confirmation and rejection passed.'
        );
      } finally {
        await browser.close();
      }
    }
  );
