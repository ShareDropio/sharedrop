import { randomUUID } from 'node:crypto';
import handler from '../api/main.js';
export function fixture() {
  const tables = new Map(),
    grants = new Map(),
    sent = [];
  const table = (k) => {
    if (!tables.has(k)) tables.set(k, []);
    return tables.get(k);
  };
  const match = (row, q) =>
    Object.entries(q).every(([k, v]) =>
      k === '$or'
        ? v.some((sub) => match(row, sub))
        : typeof v === 'object' && v !== null
        ? Object.entries(v).every(([op, n]) =>
            op === '$gt' ? row[k] > n : op === '$lte' ? row[k] <= n : false
          )
        : row[k] === v
    );
  const ds = {
    transaction: (f) => f(ds),
    insert: (t, d) => {
      const id = randomUUID();
      table(t).push({ ...d, id });
      return id;
    },
    findOne: (t, q) => {
      const d = table(t).find((r) => match(r, q));
      return d ? { ...d } : null;
    },
    find: (t, q, o) =>
      table(t)
        .filter((r) => match(r, q))
        .slice(0, o.limit)
        .map((r) => ({ ...r })),
    count: (t, q) => table(t).filter((r) => match(r, q)).length,
    delete: (t, q) =>
      tables.set(
        t,
        table(t).filter((r) => !match(r, q))
      ),
    update: (t, q, u) =>
      table(t)
        .filter((r) => match(r, q))
        .forEach((r) => Object.assign(r, u.$set)),
  };
  function handle(
    req,
    member,
    assets = { read: () => '', fetch: () => new Response(null, { status: 404 }) }
  ) {
    return handler.fetch(req, {
      holm: {
        app: { ds },
        web: assets,
        private: assets,
        auth: {
          getMember: () => (member ? { id: member } : null),
          getAccountURL: (p) => '/auth/account?redirect=' + encodeURIComponent(p),
          getLoginURL: (p) => '/auth/login?redirect=' + encodeURIComponent(p),
          getLogoutURL: () => '/auth/logout',
        },
        realtime: {
          grant: (m, ch) => grants.set(ch, m),
          revoke: (m, ch) => {
            if (grants.get(ch) === m) grants.delete(ch);
          },
          broadcast: (channel, event) => sent.push({ channel, event }),
        },
      },
    });
  }
  return { handle, ds, sent, grants, tables };
}
