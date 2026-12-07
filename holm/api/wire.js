// The UI uses the upstream wire vocabulary. Rebuild each allowed payload; never relay arbitrary data.
const str = (s, max) => typeof s === 'string' && s.length <= max;
const uint = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
export function wire(d) {
  if (!d || typeof d.tid !== 'string' || !/^[a-z0-9]{1,40}$/.test(d.tid)) return null;
  const m = { t: d.t, tid: d.tid };
  if (d.rd !== undefined) {
    if (!uint(d.rd, 10)) return null;
    m.rd = d.rd;
  }
  switch (d.t) {
    case 'offer':
      if (
        !uint(d.count, 4096) ||
        !d.count ||
        !uint(d.total, 8 * 1024 ** 3) ||
        !Array.isArray(d.files) ||
        d.files.length !== Math.min(d.count, 20)
      )
        return null;
      if (!d.files.every((f) => f && str(f.n, 120) && uint(f.s, d.total))) return null;
      return {
        ...m,
        count: d.count,
        total: d.total,
        files: d.files.map((f) => ({ n: f.n, s: f.s })),
        rs: 1,
        ...(d.re === 1 ? { re: 1 } : {}),
      };
    case 'sdp':
      if (!['offer', 'answer'].includes(d.sdp?.type) || !str(d.sdp.sdp, 24000)) return null;
      return { ...m, sdp: { type: d.sdp.type, sdp: d.sdp.sdp } };
    case 'ice': {
      const c = d.c;
      if (
        !c ||
        !str(c.candidate, 2048) ||
        !(c.sdpMid == null || str(c.sdpMid, 100)) ||
        !(c.sdpMLineIndex == null || uint(c.sdpMLineIndex, 255))
      )
        return null;
      return {
        ...m,
        c: { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null },
      };
    }
    case 'accept':
      return { ...m, rs: 1 };
    case 'fail':
      return {
        ...m,
        r: ['storage', 'no_webrtc', 'ice_timeout', 'ice_failed', 'channel_closed', 'peer_left'].includes(d.r)
          ? d.r
          : 'other',
      };
    case 'decline':
    case 'lost':
    case 'resume':
    case 'fin':
    case 'cancel':
      return m;
    default:
      return null;
  }
}
