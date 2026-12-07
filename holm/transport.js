// Narrow socket-like seam for the upstream signaling protocol. Bytes still travel on its RTCDataChannel.
export function transport(session, onSessionError) {
  const sockets = new Set();
  let stopped = false;
  const scope = 'sd2:' + session.scope + ':';
  const storage = () => (session.signedIn ? localStorage : sessionStorage);
  const get = (k) => {
    try {
      return storage().getItem(scope + k);
    } catch {
      return null;
    }
  };
  const set = (k, v) => {
    try {
      storage().setItem(scope + k, v);
    } catch {
      /* memory-only device */
    }
  };
  let device = get('device');
  if (!/^[a-f0-9-]{36}$/.test(device || '')) {
    device = crypto.randomUUID();
    set('device', device);
  }
  async function post(body, ticket) {
    const ctl = new AbortController(),
      timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const res = await fetch('/api/device', {
        method: 'POST',
        mode: 'same-origin',
        // Some browsers send Origin: null on a POST under the page's no-referrer
        // policy. Send only the origin, only to this host (redirects are refused).
        referrerPolicy: 'strict-origin',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        keepalive: body.type === 'leave',
        signal: ctl.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-SD-Account': session.scope,
          ...(ticket ? { 'X-SD-Ticket': ticket } : {}),
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        if ((res.status === 401 || res.status === 403) && !stopped) {
          void shutdown();
          onSessionError?.();
        }
        throw Error('Device request failed: ' + res.status);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
  class Port {
    constructor() {
      this.readyState = 0;
      this.serial = Promise.resolve();
      this.asks = new Set();
      sockets.add(this);
      queueMicrotask(() => {
        if (!stopped && !this.dead) {
          this.readyState = 1;
          this.onopen?.();
        }
      });
    }
    emit(m) {
      if (!this.dead && !stopped) {
        if (['paired', 'peer-joined', 'peer-left'].includes(m.type)) this.roster = null;
        this.onmessage?.({ data: JSON.stringify(m) });
      }
    }
    send(text) {
      const m = JSON.parse(text);
      if (this.dead || stopped || m.type === 'stat') return;
      this.serial = this.serial
        .then(async () => {
          if (m.type === 'hello') {
            const r = await post({ type: 'hello', device, name: m.name, platform: m.platform });
            this.ticket = r.ticket;
            this.peer = r.peer;
            if (this.dead || stopped) return;
            if (!session.signedIn) {
              void this.refresh(true);
              return;
            }
            const ws = new WebSocket(
              (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/_ws'
            );
            this.ws = ws;
            this.timeout = setTimeout(() => this.close(), 10000);
            ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', channel: r.channel }));
            ws.onclose = ws.onerror = () => this.close();
            ws.onmessage = (e) => {
              try {
                for (const line of e.data.split('\n').filter(Boolean)) {
                  const msg = JSON.parse(line);
                  if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
                  if (msg.type === 'error') {
                    this.close();
                    return;
                  }
                  if (msg.channel !== r.channel || this.dead) continue;
                  if (msg.type === 'subscribed' && !this.started) {
                    this.started = true;
                    clearTimeout(this.timeout);
                    void this.refresh(true);
                  }
                  if (msg.type === 'message') {
                    const event = msg.data;
                    if (event.type === 'pair-request') this.asks.add(event.rid);
                    if (event.type === 'signal' && event.sender)
                      this.emit({ type: 'peer-joined', peer: event.sender });
                    this.emit(event);
                  }
                }
              } catch {
                this.close();
              }
            };
          } else if (this.ticket) {
            if (m.type === 'pair-create' || m.type === 'pair-join') this.pairingUntil = Date.now() + 60000;
            const r = await post(m, this.ticket);
            for (const e of r.events || []) this.emit(e);
          }
        })
        .catch(() => {
          this.close();
        });
    }
    async refresh(first) {
      try {
        const r = await post({ type: 'presence' }, this.ticket);
        if (this.dead || stopped) return;
        if (first)
          this.emit({
            type: 'welcome',
            you: { id: this.peer },
            rtc: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] },
          });
        // Forget/expiry on either device also removes stale linked entries in this browser.
        set('lwP2pPairs', JSON.stringify(r.linked));
        const roster = JSON.stringify(r.peers);
        if (roster !== this.roster) {
          this.roster = roster;
          this.emit({ type: 'peers', peers: r.peers });
        }
        const pending = new Set(r.pending.map((a) => a.rid));
        for (const rid of this.asks) if (!pending.has(rid)) this.emit({ type: 'pair-request-gone', rid });
        for (const a of r.pending) if (!this.asks.has(a.rid)) this.emit({ type: 'pair-request', ...a });
        this.asks = pending;
        for (const event of r.events || []) this.emit(event);
        // Idle guests need no low-latency inbox until a code exchange or a peer is online.
        const activeGuest =
          !session.signedIn && (r.peers.length || pending.size || this.pairingUntil > Date.now());
        this.timer = setTimeout(() => this.refresh(false), activeGuest ? 1100 : 4500);
      } catch {
        this.close();
      }
    }
    close() {
      if (this.dead) return this.closed;
      this.dead = true;
      this.readyState = 3;
      clearTimeout(this.timer);
      clearTimeout(this.timeout);
      if (this.ws) {
        this.ws.onclose = this.ws.onerror = this.ws.onmessage = this.ws.onopen = null;
        this.ws.close();
      }
      // Finish queued forget/answer operations, then retire this lease before ending the cookie session.
      this.closed = this.serial
        .then(() => this.ticket && post({ type: 'leave' }, this.ticket))
        .catch(() => {})
        .finally(() => {
          sockets.delete(this);
          this.onclose?.({ code: 1000 });
        });
      return this.closed;
    }
  }
  async function shutdown() {
    stopped = true;
    dispatchEvent(new Event('sd-stop'));
    await Promise.all([...sockets].map((s) => s.close()));
  }
  return {
    socket: () => new Port(),
    shutdown,
    scope,
    storage,
    get stopped() {
      return stopped;
    },
  };
}
