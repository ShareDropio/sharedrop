import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './fixture.mjs';
import { transact } from '../api/signaling.js';

function setup() {
  const f = fixture();
  let now = Date.now();
  const call = (owner, ticket, b) => transact(f.ds, owner, ticket, b, now);
  const open = (owner = null, device = randomUUID()) => {
    const lease = call(owner, null, { type: 'hello', name: 'Browser', platform: 'other', device });
    assert.ok(lease.ticket);
    const send = (type, extra = {}) => call(owner, lease.ticket, { type, ...extra });
    send('presence');
    return { ...lease, send, device };
  };
  const link = (issuer, joiner) => {
    const [{ code }] = issuer.send('pair-create').events;
    assert.equal(joiner.send('pair-join', { code }).events[0].type, 'pair-pending');
    const [{ rid }] = issuer.send('presence').pending;
    return issuer.send('pair-answer', { rid, accept: true }).events[0].key;
  };
  return {
    ...f,
    call,
    open,
    link,
    tick: (ms) => {
      now += ms;
    },
  };
}
const signal = (to) => ({
  to,
  data: { t: 'offer', tid: 'demo', count: 1, total: 3, files: [{ n: 'file.txt', s: 3 }] },
});

test('guest devices never share discovery, tickets do not cross identity modes, and no unlinked signals are delivered', () => {
  const w = setup(),
    a = w.open(),
    b = w.open(),
    member = w.open('alice', a.device);
  for (const src of [a, b, member]) {
    assert.deepEqual(src.send('presence').peers, []);
    for (const dst of [a, b, member].filter((d) => d !== src))
      assert.equal(src.send('signal', signal(dst.peer)).events[0].error, 'peer_unavailable');
  }
  assert.equal(w.call(null, member.ticket, { type: 'presence' }).status, 410);
  assert.equal(w.call('alice', a.ticket, { type: 'presence' }).status, 410);
  assert.equal(w.ds.count('sdguestmail', {}), 0);
  assert.notEqual(member.peer, a.peer);
  assert.equal(a.channel, undefined);
});

test('guest delivery is single-consumer, bounded, and drops forgotten, expired or rotated-lease signals', () => {
  const w = setup(),
    a = w.open('member'),
    b = w.open(),
    stranger = w.open();
  const key = w.link(a, b);
  b.send('presence');
  const offer = () => a.send('signal', signal(b.peer));
  offer();
  assert.deepEqual(stranger.send('presence').events, []);
  assert.deepEqual(
    b.send('presence').events.map((e) => e.type),
    ['signal']
  );
  assert.deepEqual(b.send('presence').events, []);
  offer();
  w.tick(21000);
  assert.deepEqual(b.send('presence').events, []);
  for (let i = 0; i < 32; i++) assert.deepEqual(offer().events, []);
  assert.equal(offer().events[0].type, 'error');
  a.send('pair-forget', { key });
  assert.deepEqual(b.send('presence').events, []);
  w.link(a, b);
  offer();
  const fresh = w.open(null, b.device);
  assert.notEqual(fresh.ticket, b.ticket);
  assert.equal(b.send('presence').status, 410);
  assert.deepEqual(fresh.send('presence').events, []);
  w.tick(20 * 60000 + 1);
  const after = w.open(null, b.device);
  assert.notEqual(after.peer, b.peer);
  assert.deepEqual(after.send('presence').linked, []);
});

test('guest guesses are capped across new devices; members keep their own budget', () => {
  const w = setup();
  for (let d = 0; d < 4; d++) {
    const g = w.open();
    for (let n = 0; n < 6; n++)
      assert.equal(g.send('pair-join', { code: '000000' }).events[0].error, 'invalid');
  }
  assert.equal(w.open().send('pair-join', { code: '000000' }).events[0].error, 'rate_limited');
  assert.equal(w.open('member').send('pair-join', { code: '000000' }).events[0].error, 'invalid');
});

test('guest API requires same-origin intent, never accepts a supplied member identity, and grants no socket access', async () => {
  const f = fixture(),
    origin = 'https://test.invalid';
  const get = await f.handle(new Request(origin + '/api/session'), null);
  assert.deepEqual(await get.json(), { signedIn: false, scope: 'guest' });
  const post = (member, scope, from, body, ticket) =>
    f.handle(
      new Request(origin + '/api/device', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SD-Account': scope,
          Origin: from,
          ...(ticket ? { 'X-SD-Ticket': ticket } : {}),
        },
        body: JSON.stringify(body),
      }),
      member
    );
  const body = {
    type: 'hello',
    name: 'Browser',
    platform: 'other',
    device: randomUUID(),
    owner: 'alice',
    guest: false,
  };
  assert.equal((await post(null, 'guest', 'https://elsewhere.invalid', body)).status, 403);
  assert.equal((await post('alice', 'guest', origin, body)).status, 403);
  assert.equal((await post(null, 'alice', origin, body)).status, 401);
  const hello = await (await post(null, 'guest', origin, body)).json();
  assert.deepEqual(Object.keys(hello).sort(), ['peer', 'ticket']);
  assert.equal((await post(null, 'guest', origin, { type: 'presence' }, hello.ticket)).status, 200);
  assert.equal(f.grants.size, 0);
  assert.equal(f.ds.count('sddevices', { owner: 'alice' }), 0);
});
