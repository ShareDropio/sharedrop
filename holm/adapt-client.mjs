// Build-time seam for the pinned published client. Leave the original deploy files untouched.
import { createHash } from 'node:crypto';
export function adapt(s) {
  if (
    createHash('sha256').update(s).digest('hex') !==
    '970ecb359c5f5f5629aab3e41c4b82a816536289a9c57d72eab0b7a82345eb98'
  )
    throw Error('Review the changed upstream client before packaging');
  function one(a, b) {
    if (s.split(a).length !== 2) throw Error('Missing or ambiguous integration point: ' + a);
    s = s.replace(a, () => b);
  }
  function block(a, b, replacement = '') {
    const i = s.indexOf(a),
      j = s.indexOf(b, i + a.length);
    if (i < 0 || j < i) throw Error('Missing block: ' + a);
    one(s.slice(i, j), replacement);
  }
  one("const SIGNAL_URL = 'wss://p2p.limewire.network/ws';", '');
  one('new WebSocket(SIGNAL_URL)', 'window.ShareDropHolm.socket()');
  one(
    'if (!HAS_RTC || (tabBus && !tabRelease)) return;',
    'if (window.ShareDropHolm.stopped || !HAS_RTC || (tabBus && !tabRelease)) return;'
  );
  one('if (retryTimer) return;', 'if (window.ShareDropHolm.stopped || retryTimer) return;');
  for (const k of ['lwP2pPairs', 'lwP2pName']) one(`= '${k}';`, `= window.ShareDropHolm.scope + '${k}';`);
  for (const op of ['getItem', 'setItem', 'removeItem'])
    one(`localStorage.${op}(`, `window.ShareDropHolm.storage().${op}(`);
  block('const SUPPORT_LANGS =', 'const SITE_NAME =');
  block('const ga =', 'const ADJECTIVES =', 'const ga = () => {};\nconst report = () => {};\n');
  block("  const alt = el('div', 'lw-p2p-alt');", 'let stageGeo =', '}\n');
  block('const linkInstead =', 'const summary =');
  block('  const linkCta =', "  if (tr.state === 'offer' && tr.role === 'recv')");
  s = s
    .replace(/^.*\blinkCta\(.*$\n/gm, '')
    .replace("if (tr.role === 'send') {\n    } else if (IS_TOUCH)", "if (tr.role === 'recv' && IS_TOUCH)");
  one(
    "      if (tr.role === 'send') actions.append(button('lw-p2p-btn', t('send_link_instead'), () => linkInstead(tr)));\n      else note(t('ask_for_link', { name }));",
    ''
  );
  one(
    "    if (tr.role === 'send') {\n    } else {\n      note(t('ask_for_link', { name }));\n    }\n    if (noPath) supportLine();",
    ''
  );
  // The client includes translations for cloud-only hints. Never display a non-existent fallback.
  one(
    '  let text = (LW_P2P_I18N[lang] || {})',
    `  const holmHints = {pair_ask_note:'{platform}. Link only if you recognize this device.',pair_ttl_note:'Guest links expire after 20 minutes of inactivity; member links after 30 days.',hint_searching:'Open ShareDrop on the other device and connect with a code.',hint_empty:'No devices yet. Connect with a code to link another browser.',hint_offline:'Not connected. Retrying…',hint_no_webrtc:'Open ShareDrop in a browser with WebRTC support.',folders_by_link:'Choose files inside the folder to send them.',warn_big_send:'Large files may exceed the receiving device’s memory.',warn_big_recv:'Large files may exceed this device’s memory.',slow_connect:'Still connecting. Some VPNs and networks block direct transfers.',fail_storage_recv:'This device ran out of memory. Try a smaller file.'};
  let text = holmHints[key] || (LW_P2P_I18N[lang] || {})`
  );
  // Device IDs in Holm survive reconnects. Never resume a transfer to a name lookalike.
  block('  const all = Array.from(peers.values());', '\n};\npicker.addEventListener', '  return null;');
  one(
    'const samePeer = (tr, peer) => !!peer && ((tr.peerPk && peer.pk === tr.peerPk) || (peer.name === tr.peerName && peer.platform === tr.peerPlatform));',
    'const samePeer = (tr, peer) => !!peer && tr.peerId === peer.id;'
  );
  one(
    "case 'resume':\n      if (!tr || tr.role !== 'recv') break;",
    "case 'resume':\n      if (!tr || tr.role !== 'recv' || !tr.approved) break;"
  );
  one(
    "  tr.state = 'connecting';\n  if (!again) ga('p2p_accept'",
    "  if (again && !tr.approved) return;\n  tr.approved = true;\n  tr.state = 'connecting';\n  if (!again) ga('p2p_accept'"
  );
  one(
    'updateHint();\nclaimDevice();',
    `addEventListener('hashchange',()=>{if(me && !window.ShareDropHolm.stopped)joinFromHash();});
addEventListener('sd-stop',()=>{
    clearTimeout(retryTimer); clearTimeout(tabStealTimer); clearTimeout(tabSleepTimer);
    for(const tr of transfers.values()){tr.ended=true; clearTimeout(tr.awayTimer); clearTimeout(tr.resumeTimer); dropPc(tr); closeCard(tr);}
    transfers.clear(); peers.clear(); pairAsk.clear(); pairView.close(); me=null; ws=null; state='offline'; renderPeers();
  });
updateHint();\nclaimDevice();`
  );
  if (/p2p\.limewire\.network|SENTRY_ENVELOPE|window\.fileSharingLib|uploadAsLink\(|linkInstead\(/.test(s))
    throw Error('Unexpected remote integration');
  return s;
}
