import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { fixture } from './fixture.mjs';

test('a denied mobile guest handshake stops safely instead of reloading the page', async () => {
  const browser = await chromium.launch({executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
  try {
    const page = await browser.newPage({isMobile:true, hasTouch:true, viewport:{width:390,height:844}});
    const origin = 'http://127.0.0.1:4193';
    const room = await readFile('build/holm/api/room.html','utf8');
    const root = await fixture().handle(new Request(origin),null,{read:()=>room});
    const html = await root.text();
    let loads=0, opens=0;
    await page.addInitScript(()=>{const fetchOriginal=window.fetch;window.fetch=(url,options)=>{
      if(url==='/api/device')window.devicePolicy=options.referrerPolicy;
      return fetchOriginal(url,options);
    };});
    await page.route('**/*',async route=>{
      const u=new URL(route.request().url());if(u.origin!==origin)return route.abort();
      if(u.pathname==='/'){loads++;return route.fulfill({headers:Object.fromEntries(root.headers),body:html});}
      if(u.pathname==='/api/session')return route.fulfill({json:{signedIn:false,scope:'guest'}});
      if(u.pathname==='/api/device'){opens++;return route.fulfill({status:403,json:{error:'Session changed'}});}
      return route.fulfill({path:'build/holm/web'+u.pathname});
    });
    await page.goto(origin);
    await page.getByRole('alert').filter({hasText:'could not verify this session'}).waitFor({timeout:6000});
    assert.equal(loads,1);assert.equal(opens,1);
    assert.deepEqual(await page.evaluate(()=>[window.devicePolicy,window.ShareDropHolm.stopped]),['strict-origin',true]);
  } finally { await browser.close(); }
});
