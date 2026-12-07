import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { transact } from '../api/signaling.js';
import { fixture } from './fixture.mjs';
const start = 1_800_000_000_000;
function world() {
  const f = fixture();
  let now = start;
  const msg = (owner, ticket, body) => transact(f.ds, owner, ticket, body, now);
  function device(owner, secret = randomUUID()) {
    const r = msg(owner, null, { type: 'hello', device: secret, name: 'Silver Fox', platform: 'linux' });
    assert.ok(r.ticket);
    const send = (type, more = {}) => msg(owner, r.ticket, { type, ...more });
    send('presence');
    return { ...r, owner, secret, send };
  }
  return {
    ...f,
    msg,
    device,
    advance: (n) => {
      now += n;
    },
  };
}
const getCode = (d) => d.send('pair-create').events[0].code;
const offer = (to) => ({
  to,
  data: { t: 'offer', tid: 'sample', rd: 0, count: 1, total: 3, files: [{ n: 'sample.txt', s: 3 }] },
});
test('stale member sessions, CSRF, account switches and unrecognized routes are refused', async () => {
  const f = fixture(),
    url = 'https://test.invalid/api/device';
  const post = (owner, scope, origin, body = '{}') =>
    f.handle(
      new Request(url, {
        method: 'POST',
        headers: { 'X-SD-Account': scope, Origin: origin, 'Content-Type': 'application/json' },
        body,
      }),
      owner
    );
  assert.equal((await post(null, 'a', 'https://test.invalid')).status, 401);
  assert.equal((await post('a', 'a', 'https://elsewhere.invalid')).status, 403);
  assert.equal((await post('a', 'b', 'https://test.invalid')).status, 403);
  assert.equal((await post('a', 'a', 'https://test.invalid', 'x'.repeat(33000))).status, 413);
  assert.equal((await f.handle(new Request('https://test.invalid/api/main.js'), 'a')).status, 404);
  for (const member of [null, 'a']) {
    for (const path of ['join', 'presence', 'signal', 'leave']) {
      assert.equal(
        (await f.handle(new Request(`https://test.invalid/api/${path}`, { method: 'POST' }), member)).status,
        404
      );
    }
    assert.equal(
      (await f.handle(new Request('https://test.invalid/rooms/' + randomUUID()), member)).status,
      404
    );
  }
  assert.equal(f.tables.size, 0);
});
test('older start bookmarks return to the root with only a supported language', async () => {
  const f = fixture();
  for (const [query, want] of [
    ['', '/'],
    ['?lang=fr', '/?lang=fr'],
    ['?lang=nope&next=elsewhere', '/'],
  ]) {
    const r = await f.handle(new Request('https://test.invalid/start' + query), null);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), want);
  }
});
test('roster is account-scoped; directed signaling needs a live contact; no ticket or inbox in public cards', () => {
  const w = world(),
    a = w.device('alice'),
    a2 = w.device('alice'),
    b = w.device('bob');
  assert.deepEqual(a.send('presence').peers, [
    { id: a2.peer, name: 'Silver Fox', platform: 'linux', via: 'net' },
  ]);
  assert.deepEqual(b.send('presence').peers, []);
  assert.equal(a.send('signal', offer(b.peer)).events[0].error, 'peer_unavailable');
  assert.equal(w.msg('bob', a.ticket, { type: 'presence' }).status, 410);
  const r = a.send('signal', offer(a2.peer));
  assert.equal(r.messages[0].channel, a2.channel);
  assert.equal(r.messages[0].event.from, a.peer);
  assert.equal(a.send('signal', { ...offer(a2.peer), data: { t: 'file', tid: 't' } }).status, 400);
  assert.ok(!JSON.stringify([...w.tables]).includes('sample.txt'));
  a2.send('leave');
  assert.equal(a.send('signal', offer(a2.peer)).events[0].error, 'peer_unavailable');
});
test('codes expire, are consumed once, and require issuer consent; rejection and forget grant no access', () => {
  const w = world(),
    a = w.device('A'),
    b = w.device('B'),
    c = w.device('C');
  const code = getCode(a);
  assert.match(code, /^\d{6}$/);
  w.advance(31000);
  assert.equal(b.send('pair-join', { code }).events[0].error, 'invalid');
  const next = getCode(a);
  const req = b.send('pair-join', { code: next }).messages[0].event;
  assert.equal(c.send('pair-join', { code: next }).events[0].error, 'invalid');
  assert.equal(c.send('pair-answer', { rid: req.rid, accept: true }).events[0].error, 'invalid');
  a.send('pair-answer', { rid: req.rid, accept: false });
  assert.equal(b.send('signal', offer(a.peer)).events[0].error, 'peer_unavailable');
  const second = b.send('pair-join', { code: getCode(a) }).messages[0].event;
  const linked = a.send('pair-answer', { rid: second.rid, accept: true });
  const key = linked.events[0].key;
  assert.equal(b.send('presence').peers[0].pk, key);
  c.send('pair-forget', { key });
  assert.equal(b.send('presence').peers.length, 1);
  assert.equal(b.send('signal', offer(a.peer)).messages[0].channel, a.channel);
  a.send('pair-forget', { key });
  assert.equal(b.send('presence').peers.length, 0);
});
test('guess budget survives creating another device and resets after its window', () => {
  const w = world(),
    b = w.device('B');
  for (let i = 0; i < 6; i++)
    assert.equal(b.send('pair-join', { code: '000000' }).events[0].error, 'invalid');
  const other = w.device('B');
  assert.equal(other.send('pair-join', { code: '000000' }).events[0].error, 'rate_limited');
  w.advance(61000);
  assert.equal(b.send('presence').status, 410);
  const fresh = w.device('B', b.secret);
  assert.equal(fresh.peer, b.peer);
  assert.equal(fresh.send('pair-join', { code: '000000' }).events[0].error, 'invalid');
});
test('fresh leases invalidate old tickets and pending answers; paired links expire after inactivity', () => {
  const w = world(),
    a = w.device('a'),
    b = w.device('b');
  let ask = b.send('pair-join', { code: getCode(a) }).messages[0].event;
  const again = w.device('a', a.secret);
  assert.equal(again.peer, a.peer);
  assert.notEqual(again.channel, a.channel);
  assert.equal(a.send('presence').status, 410);
  assert.equal(again.send('pair-answer', { rid: ask.rid, accept: true }).events[0].error, 'invalid');
  ask = b.send('pair-join', { code: getCode(again) }).messages[0].event;
  again.send('pair-answer', { rid: ask.rid, accept: true });
  w.advance(30 * 86400000 + 1);
  const aa = w.device('a', a.secret),
    bb = w.device('b', b.secret);
  assert.deepEqual(aa.send('presence').peers, []);
  assert.deepEqual(bb.send('presence').peers, []);
});
