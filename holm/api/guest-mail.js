// Anonymous sockets cannot receive Holm member-private events. Keep at most one small
// ordered batch per guest lease, readable only after its ticket has been validated.
export const MAIL = 'sdguestmail';
const TTL = 20000;
export function enqueue(tx, dest, event, now) {
  // Pending requests are already reconciled on every heartbeat.
  if (event.type === 'pair-request' || event.type === 'pair-request-gone') return true;
  const row = tx.findOne(MAIL, { inbox: dest.inbox });
  const items = (row?.items || []).filter((x) => x.until > now);
  items.push({ until: now + TTL, event });
  if (items.length > 32 || new TextEncoder().encode(JSON.stringify(items)).length > 49152) return false;
  const data = { items, expires: now + TTL };
  if (row) tx.update(MAIL, { id: row.id }, { $set: data });
  else tx.insert(MAIL, { inbox: dest.inbox, ...data });
  return true;
}
export function drain(tx, device, peers, now) {
  const row = tx.findOne(MAIL, { inbox: device.inbox });
  if (!row) return [];
  tx.delete(MAIL, { id: row.id });
  return row.items
    .filter(
      ({ until, event }) =>
        until > now &&
        (event.type === 'signal'
          ? peers.some((p) => p.id === event.from && p.pk === event.sender.pk)
          : event.type === 'paired'
          ? peers.some((p) => p.id === event.peer.id && p.pk === event.key)
          : true)
    )
    .map((x) => x.event);
}
