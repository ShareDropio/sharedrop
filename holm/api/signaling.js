import { MAIL, enqueue, drain } from './guest-mail.js';
import { wire } from './wire.js';
// Server-owned device IDs are public to contacts. Device credentials, per-connection tickets,
// member IDs and random private inbox names never appear in the roster or file offers.
const D = 'sddevices',
  L = 'sdlinks',
  A = 'sdrequests',
  B = 'sdbudgets';
const DAY = 86400000,
  LEASE = 60000,
  LIFE = 30 * DAY,
  GUEST_LIFE = 20 * 60000,
  CODE = 30000;
const uuid = (v) =>
  typeof v === 'string' && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(v);
const id = () => crypto.randomUUID();
const pairKey = () => id().replace(/-/g, '');
const label = (s) =>
  typeof s === 'string' &&
  s.length > 0 &&
  s.length <= 40 &&
  !/[\x00-\x1f\x7f<>\u202a-\u202e\u2066-\u2069]/.test(s);
const platforms = ['ios', 'android', 'mac', 'windows', 'linux', 'chromeos', 'other'];
const channel = (d) => 'private:sd2-' + d.inbox;
const card = (d, key) => ({
  id: d.peer,
  name: d.name,
  platform: d.platform,
  via: key ? 'pair' : 'net',
  ...(key ? { pk: key } : {}),
});
const online = (d, now) => d && d.ready && d.until > now;
const reply = (...events) => ({ events });
const pairError = (error) => reply({ type: 'pair-error', error });
const fail = (status, error) => ({ status, error });
const update = (tx, table, row, patch) => tx.update(table, { id: row.id }, { $set: patch });
const edge = (a, b) => (a < b ? { lo: a, hi: b } : { lo: b, hi: a });
const incident = (p) => ({ $or: [{ lo: p }, { hi: p }] });
const budget = (tx, owner, kind, now, cap, ms) => {
  const q = { owner, kind };
  const row = tx.findOne(B, q);
  if (!row) {
    if (tx.count(B, {}) >= 4096) return false;
    tx.insert(B, { ...q, num: 1, expires: now + ms });
    return true;
  }
  if (row.expires <= now) {
    update(tx, B, row, { num: 1, expires: now + ms });
    return true;
  }
  if (row.num >= cap) return false;
  update(tx, B, row, { num: row.num + 1 });
  return true;
};
function codeNumber() {
  const a = new Uint32Array(1);
  do {
    crypto.getRandomValues(a);
  } while (a[0] >= 4294000000);
  return String(a[0] % 1000000).padStart(6, '0');
}
function roster(tx, m, now) {
  const rows = new Map(),
    linked = [];
  if (!m.guest)
    for (const p of tx.find(D, { owner: m.owner, ready: true, until: { $gt: now } }, { limit: 32 }))
      if (!p.guest && p.peer !== m.peer) rows.set(p.peer, card(p));
  for (const l of tx.find(L, { ...incident(m.peer), expires: { $gt: now } }, { limit: 20 })) {
    const p = tx.findOne(D, { peer: l.lo === m.peer ? l.hi : l.lo });
    if (!p) continue;
    const ttl = m.guest || p.guest ? GUEST_LIFE : LIFE;
    let expiry = l.expires;
    if (online(p, now)) {
      rows.set(p.peer, card(p, l.key));
      if (expiry < now + ttl * 0.95) {
        expiry = now + ttl;
        update(tx, L, l, { expires: expiry });
      }
    }
    linked.push({ k: l.key, n: p.name, s: expiry - ttl });
  }
  return { peers: [...rows.values()], linked };
}
export function transact(tx, owner, ticket, b, now = Date.now()) {
  // A null principal is selected only by the HTTP handler, never by the request body.
  const guest = owner === null;
  const group = guest ? { guest: true } : { owner };
  const ttl = guest ? GUEST_LIFE : LIFE;
  if (b.type === 'hello') {
    if (!uuid(b.device) || !label(b.name) || !platforms.includes(b.platform))
      return fail(400, 'Invalid device');
    if (guest && !budget(tx, '$guest-pool', 'opens', now, 40, 60000)) return fail(429, 'Guest service busy');
    for (const t of [D, L, A, B, MAIL]) tx.delete(t, { expires: { $lte: now } });
    if (!guest && !budget(tx, owner, 'opens', now, 40, 60000)) return fail(429, 'Try again later');
    const old = tx.findOne(D, { ...group, secret: b.device });
    if (!old && (tx.count(D, group) >= (guest ? 96 : 32) || tx.count(D, {}) >= 2048))
      return fail(429, 'Device limit');
    const d = {
      ...(guest ? { guest: true } : { owner }),
      secret: b.device,
      peer: old?.peer || id(),
      name: b.name,
      platform: b.platform,
      ticket: id(),
      inbox: id(),
      ready: false,
      until: now + LEASE,
      expires: now + ttl,
      code: '',
      codeUntil: 0,
    };
    if (old?.guest) tx.delete(MAIL, { inbox: old.inbox });
    if (old) update(tx, D, old, d);
    else tx.insert(D, d);
    return {
      ticket: d.ticket,
      peer: d.peer,
      ...(guest ? {} : { channel: channel(d), grant: d, ...(old ? { revoke: old } : {}) }),
    };
  }
  if (!uuid(ticket)) return fail(403, 'Missing device ticket');
  const m = tx.findOne(D, { ...group, ticket, until: { $gt: now } });
  if (!m || !!m.guest !== guest) return fail(410, 'Session expired');
  const actor = guest ? '$guest:' + m.peer : owner;
  const messages = [];
  function notify(dest, event) {
    if (!online(dest, now)) return false;
    if (dest.guest) return enqueue(tx, dest, event, now);
    messages.push({ channel: channel(dest), event });
    return true;
  }
  if (b.type === 'leave') {
    update(tx, D, m, { ticket: '', ready: false, until: 0, code: '', codeUntil: 0 });
    tx.delete(A, { $or: [{ src: m.peer }, { dst: m.peer }] });
    if (guest) tx.delete(MAIL, { inbox: m.inbox });
    return guest ? reply() : { revoke: m, events: [] };
  }
  if (b.type === 'presence') {
    if (!budget(tx, actor, 'presence', now, guest ? 90 : 200, 60000)) return fail(429, 'Slow down');
    if (!m.ready || m.until < now + LEASE - 10000)
      update(tx, D, m, { ready: true, until: now + LEASE, expires: now + ttl });
    const asks = tx.find(A, { dst: m.peer, dstTicket: ticket, expires: { $gt: now } }, { limit: 5 });
    const pending = [];
    for (const a of asks) {
      const src = tx.findOne(D, { peer: a.src, ticket: a.srcTicket });
      if (online(src, now)) pending.push({ rid: a.rid, peer: card(src) });
    }
    const list = roster(tx, m, now);
    return { ...list, pending, ...(guest ? { events: drain(tx, m, list.peers, now) } : { grant: m }) };
  }
  if (!m.ready) return fail(409, 'Subscribe before sending');
  if (!budget(tx, actor, 'commands', now, guest ? 100 : 300, 10000)) return fail(429, 'Slow down');
  if (b.type === 'rename') {
    if (!label(b.name)) return fail(400, 'Invalid device name');
    update(tx, D, m, { name: b.name });
    return reply();
  }
  if (b.type === 'pair-create') {
    if (m.code && m.codeUntil > now + 3500)
      return reply({ type: 'pair-code', code: m.code, expiresAt: m.codeUntil });
    let code;
    for (let i = 0; i < 12; i++) {
      const k = codeNumber();
      if (!tx.findOne(D, { code: k, codeUntil: { $gt: now } })) {
        code = k;
        break;
      }
    }
    if (!code) return pairError('busy');
    update(tx, D, m, { code, codeUntil: now + CODE });
    return reply({ type: 'pair-code', code, expiresAt: now + CODE });
  }
  if (b.type === 'pair-cancel') {
    update(tx, D, m, { code: '', codeUntil: 0 });
    for (const a of tx.find(A, { src: m.peer, srcTicket: ticket }, { limit: 5 })) {
      notify(tx.findOne(D, { peer: a.dst, ticket: a.dstTicket }), { type: 'pair-request-gone', rid: a.rid });
      tx.delete(A, { id: a.id });
    }
    return { messages, events: [] };
  }
  if (b.type === 'pair-join') {
    if (
      !budget(tx, actor, 'guesses', now, 6, 60000) ||
      (guest && !budget(tx, '$guest-pool', 'guesses', now, 24, 60000))
    )
      return pairError('rate_limited');
    if (typeof b.code !== 'string' || !/^\d{6}$/.test(b.code)) return pairError('invalid');
    const d = tx.findOne(D, { code: b.code, codeUntil: { $gt: now } });
    if (!online(d, now)) return pairError('invalid');
    if (d.peer === m.peer) return pairError('own_code');
    tx.delete(A, { expires: { $lte: now } });
    if (tx.count(A, { dst: d.peer }) >= 5 || tx.count(A, { src: m.peer }) >= 3 || tx.count(A, {}) >= 512)
      return pairError('busy');
    update(tx, D, d, { code: '', codeUntil: 0 });
    const rid = id();
    tx.insert(A, {
      rid,
      src: m.peer,
      dst: d.peer,
      srcTicket: m.ticket,
      dstTicket: d.ticket,
      expires: now + 60000,
    });
    notify(d, { type: 'pair-request', rid, peer: card(m) });
    return { messages, events: [{ type: 'pair-pending', peer: card(d) }] };
  }
  if (b.type === 'pair-answer') {
    if (!uuid(b.rid) || typeof b.accept !== 'boolean') return fail(400, 'Invalid answer');
    const a = tx.findOne(A, { rid: b.rid, dst: m.peer, dstTicket: ticket, expires: { $gt: now } });
    if (!a) return pairError('invalid');
    const d = tx.findOne(D, { peer: a.src, ticket: a.srcTicket });
    tx.delete(A, { id: a.id });
    if (!online(d, now)) return pairError('invalid');
    if (!b.accept) {
      notify(d, { type: 'pair-error', error: 'rejected' });
      return { messages, events: [] };
    }
    const e = edge(m.peer, d.peer);
    const old = tx.findOne(L, e);
    if (
      !old &&
      (tx.count(L, incident(m.peer)) >= 20 || tx.count(L, incident(d.peer)) >= 20 || tx.count(L, {}) >= 4096)
    ) {
      notify(d, { type: 'pair-error', error: 'busy' });
      return { messages, ...pairError('busy') };
    }
    const key = old?.key || pairKey();
    const expires = now + (guest || d.guest ? GUEST_LIFE : LIFE);
    if (old) update(tx, L, old, { expires });
    else tx.insert(L, { ...e, key, expires });
    notify(d, { type: 'paired', key, peer: card(m, key) });
    return { messages, events: [{ type: 'paired', key, peer: card(d, key) }] };
  }
  if (b.type === 'pair-forget') {
    if (typeof b.key !== 'string' || !/^[a-f0-9]{32}$/.test(b.key)) return fail(400, 'Invalid link');
    tx.delete(L, { key: b.key, ...incident(m.peer) });
    return reply();
  }
  if (b.type === 'signal') {
    if (!uuid(b.to) || b.to === m.peer) return fail(400, 'Invalid destination');
    const d = tx.findOne(D, { peer: b.to });
    const l = tx.findOne(L, { ...edge(m.peer, b.to), expires: { $gt: now } });
    if (!online(d, now) || (!l && (guest || d.guest || d.owner !== owner)))
      return reply({ type: 'error', error: 'peer_unavailable', to: b.to });
    const data = wire(b.data);
    if (!data) return fail(400, 'Invalid signal');
    if (!notify(d, { type: 'signal', from: m.peer, data, sender: card(m, l?.key) }))
      return reply({ type: 'error', error: 'peer_unavailable', to: b.to });
    return { messages, events: [] };
  }
  return fail(400, 'Unknown message');
}
export function command(env, owner, ticket, body) {
  const h = env.holm,
    r = h.app.ds.transaction((tx) => transact(tx, owner, ticket, body));
  if (r.revoke) h.realtime.revoke(owner, channel(r.revoke));
  if (r.grant) h.realtime.grant(owner, channel(r.grant), { ttlMs: LEASE });
  for (const m of r.messages || []) h.realtime.broadcast(m.channel, m.event);
  // Explicit response projection: no storage rows, secrets or recipients' channels.
  if (r.status) return { status: r.status, body: { error: r.error } };
  if (r.ticket) return { body: { ticket: r.ticket, peer: r.peer, channel: r.channel } };
  if (r.peers)
    return { body: { peers: r.peers, linked: r.linked, pending: r.pending, events: r.events || [] } };
  return { body: { events: r.events || [] } };
}
