import { command } from './signaling.js';
const langs = ['en', 'ar', 'bn', 'es', 'fr', 'id', 'ja', 'pt', 'th', 'tr', 'zh'];
const headers = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const json = (body, status = 200) => Response.json(body, { status, headers });
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
function authURL(value, url, path) {
  const u = new URL(value, url);
  if (u.origin !== url.origin || u.pathname !== path || u.username || u.password)
    throw Error('Invalid auth URL');
  return u.pathname + u.search;
}
export default {
  async fetch(req, env) {
    const h = env.holm,
      url = new URL(req.url),
      p = url.pathname;
    const lang = langs.includes(url.searchParams.get('lang')) ? url.searchParams.get('lang') : 'en';
    const back = '/' + (lang === 'en' ? '' : '?lang=' + lang);
    if (p === '/start' && req.method === 'GET')
      return new Response(null, { status: 302, headers: { ...headers, Location: back } });
    if (p === '/' && req.method === 'GET') {
      const member = h.auth.getMember();
      const who = member
        ? `<a href="${esc(
            authURL(h.auth.getAccountURL(back), url, '/auth/account')
          )}">Account</a><button type="button" id="sd-signout">Sign out</button>`
        : `<a href="${esc(authURL(h.auth.getLoginURL(back), url, '/auth/login'))}">Sign in</a>`;
      let html = h.private
        .read('room.html')
        .replace('<!--account-actions-->', () => who)
        .replace('class="sd-visitor"', member ? 'class="sd-member"' : 'class="sd-guest"')
        .replace('lang="en" dir="ltr"', `lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"`);
      return new Response(html, {
        headers: {
          ...headers,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' wss://${url.host}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
        },
      });
    }
    if (!p.startsWith('/api/')) return h.web.fetch(req);
    if (!['/api/session', '/api/device'].includes(p)) return json({ error: 'Not found' }, 404);
    if (req.method !== (p === '/api/session' ? 'GET' : 'POST'))
      return json({ error: 'Method not allowed' }, 405);
    const m = h.auth.getMember();
    const scope = m?.id ?? 'guest';
    if (p === '/api/session' && !m) return json({ signedIn: false, scope });
    if (p === '/api/session')
      return json({
        signedIn: true,
        scope: m.id,
        picture: m.picture || null,
        logoutURL: authURL(h.auth.getLogoutURL(), url, '/auth/logout'),
      });
    if (!m && req.headers.get('X-SD-Account') !== 'guest')
      return json({ error: 'Member session ended' }, 401);
    if (req.headers.get('Origin') !== url.origin || req.headers.get('X-SD-Account') !== scope)
      return json({ error: 'Session changed' }, 403);
    if (req.headers.get('Content-Type')?.split(';')[0] !== 'application/json')
      return json({ error: 'JSON required' }, 415);
    if (Number(req.headers.get('Content-Length')) > 32768) return json({ error: 'Too large' }, 413);
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength > 32768) return json({ error: 'Too large' }, 413);
    let body;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return json({ error: 'Invalid JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return json({ error: 'Invalid request' }, 400);
    const result = command(env, m?.id ?? null, req.headers.get('X-SD-Ticket'), body);
    return json(result.body, result.status || 200);
  },
};
