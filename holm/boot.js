import { transport } from './transport.js';

const account = document.querySelector('[data-account]');
const logout = document.querySelector('#sd-signout');
function status(text) {
  const p = document.getElementById('sd-status');
  p.hidden = false;
  p.textContent = text;
}
function avatar(picture) {
  if (!picture) return;
  const u = new URL(picture, location.origin);
  if (
    u.origin !== location.origin ||
    u.username ||
    u.password ||
    !/^(?:\/auth\/avatar|\/_holm\/members\/[^/]+\/avatar)$/.test(u.pathname)
  )
    return;
  const img = new Image();
  img.alt = '';
  img.width = img.height = 30;
  img.referrerPolicy = 'no-referrer';
  img.onerror = () => img.remove();
  img.src = u.href;
  account.append(img);
}
async function boot() {
  const res = await fetch('/api/session', { cache: 'no-store', mode: 'same-origin', redirect: 'error' });
  if (!res.ok) throw Error();
  const s = await res.json();
  if (typeof s.signedIn !== 'boolean' || typeof s.scope !== 'string') throw Error();
  const sessionError = () => status('ShareDrop could not verify this session. Reload the page to try again.');
  if (s.signedIn !== Boolean(logout)) {
    sessionError();
    return;
  }
  const port = (window.ShareDropHolm = transport(s, sessionError));
  if (s.signedIn) {
    // A member never inherits this tab's previous guest credential or pair list.
    try {
      for (const k of ['device', 'lwP2pPairs', 'lwP2pName']) sessionStorage.removeItem('sd2:guest:' + k);
    } catch {}
    avatar(s.picture);
    const exit = new URL(s.logoutURL, location.origin);
    if (exit.origin !== location.origin || exit.pathname !== '/auth/logout' || exit.username || exit.password)
      throw Error();
    const authBus = typeof BroadcastChannel === 'function' ? new BroadcastChannel('sd2:account') : null;
    if (authBus)
      authBus.onmessage = (event) => {
        if (event.data === s.scope) {
          void port.shutdown();
          location.reload();
        }
      };
    logout.onclick = async () => {
      logout.disabled = true;
      try {
        await port.shutdown();
        const r = await fetch(exit, {
          method: 'POST',
          headers: { Accept: 'application/json' },
          mode: 'same-origin',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) throw Error();
        authBus?.postMessage(s.scope);
        location.replace('/');
      } catch {
        logout.disabled = false;
        status('Disconnected. Sign-out was not confirmed; try Sign out again.');
      }
    };
  }
  addEventListener('pagehide', () => void port.shutdown());
  addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload();
  });
  await import('/js/sharedrop-holm.js');
}
boot().catch(() => status('Could not open ShareDrop. Check your connection, then reload.'));
