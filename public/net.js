/* 403 Words — การเชื่อมต่อแบบ peer-to-peer (WebRTC ผ่าน PeerJS)
 * หัวห้อง = เซิร์ฟเวอร์: เก็บสถานะเกมทั้งหมดในเบราว์เซอร์ของตัวเอง
 * ผู้เล่นคนอื่นต่อตรงเข้าหัวห้อง ไม่ต้องมีฐานข้อมูลหรือเซิร์ฟเวอร์ของเราเอง
 */
(function () {
  const PREFIX = 'fw403-';
  const HOST_KEY = 'fw_host'; // หัวห้องเก็บห้องไว้ เผื่อรีเฟรชหน้าแล้วกลับมาเปิดห้องต่อได้
  const HOST_TTL = 6 * 60 * 60 * 1000;
  const REQUEST_TIMEOUT = 10_000;

  const Net = {
    onState: () => {},
    onGone: () => {},
    onStatus: () => {},
    role: null, // 'host' | 'client' | null
  };

  // ตั้งค่าเซิร์ฟเวอร์จับคู่ (signaling) เองได้ด้วย ?peer=host:port (ใช้ตอนทดสอบ) ค่าเริ่มต้นใช้ PeerJS Cloud ฟรี
  function peerOptions() {
    const q = new URLSearchParams(location.search).get('peer');
    if (q) localStorage.setItem('fw_peer', q);
    const cfg = q || localStorage.getItem('fw_peer');
    if (!cfg) return { debug: 0 };
    const [host, port] = cfg.split(':');
    return { host, port: Number(port) || 9000, path: '/', secure: false, debug: 0 };
  }

  function openPeer(id) {
    return new Promise((resolve, reject) => {
      const peer = id ? new Peer(id, peerOptions()) : new Peer(peerOptions());
      const onErr = (e) => { peer.destroy(); reject(e); };
      peer.once('open', () => { peer.off('error', onErr); resolve(peer); });
      peer.once('error', onErr);
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const errText = (e) => ({
    'peer-unavailable': 'ไม่พบห้องนี้ (ตรวจสอบรหัส หรือหัวห้องอาจปิดเกมไปแล้ว)',
    network: 'เชื่อมต่อเซิร์ฟเวอร์จับคู่ไม่ได้ ตรวจสอบอินเทอร์เน็ต',
    'server-error': 'เซิร์ฟเวอร์จับคู่ขัดข้อง ลองใหม่อีกครั้ง',
    'browser-incompatible': 'เบราว์เซอร์นี้ไม่รองรับ ลองใช้ Chrome หรือ Safari เวอร์ชันใหม่',
  }[e && e.type] || 'เชื่อมต่อไม่สำเร็จ ลองใหม่อีกครั้ง');

  // =========================================================================
  // หัวห้อง
  // =========================================================================
  let host = null; // { session, peer, conns: Map<conn, playerId>, timer }

  function saveHost() {
    if (host) localStorage.setItem(HOST_KEY, JSON.stringify({ ...host.session.toJSON(), savedAt: Date.now() }));
  }

  function broadcast() {
    if (!host) return;
    const now = Date.now();
    const ids = new Set(host.session.room.players.map((p) => p.id));
    for (const [conn, pid] of host.conns) {
      if (!pid) continue;
      if (!ids.has(pid)) {
        // ถูกเชิญออกจากห้อง
        conn.send({ t: 'gone', error: 'คุณถูกเชิญออกจากห้อง' });
        host.conns.delete(conn);
        setTimeout(() => conn.close(), 500);
      } else if (conn.open) conn.send({ t: 'state', state: host.session.view(pid, now) });
    }
    saveHost();
    Net.onState(host.session.view(host.session.hostId, now));
  }

  function acceptConnection(conn) {
    host.conns.set(conn, null);
    conn.on('data', (msg) => {
      if (!host || !msg || typeof msg !== 'object') return;
      if (msg.t === 'ping') {
        const pid = host.conns.get(conn);
        if (pid) host.session.touch(pid);
        return;
      }
      if (msg.t !== 'req') return;
      const result = host.session.handle(msg.body || {});
      if (result.playerId) {
        // ผู้เล่นคนเดียวกันต่อซ้ำจากแท็บ/การเชื่อมต่อใหม่ → ปิดอันเก่า
        for (const [c, pid] of host.conns) if (pid === result.playerId && c !== conn) { host.conns.delete(c); c.close(); }
        host.conns.set(conn, result.left ? null : result.playerId);
      }
      conn.send({ t: 'res', id: msg.id, result });
      broadcast();
    });
    conn.on('close', () => {
      if (!host) return;
      const pid = host.conns.get(conn);
      host.conns.delete(conn);
      if (pid && ![...host.conns.values()].includes(pid)) host.session.offline(pid);
      broadcast();
    });
    conn.on('error', () => {});
  }

  async function startHosting(session, { retries = 0 } = {}) {
    let peer;
    for (let i = 0; ; i++) {
      try {
        peer = await openPeer(PREFIX + session.room.code);
        break;
      } catch (e) {
        // หลังรีเฟรช รหัสเดิมอาจยังค้างที่เซิร์ฟเวอร์จับคู่สักครู่
        if (e.type === 'unavailable-id' && i < retries) {
          Net.onStatus('กำลังเปิดห้องเดิมอีกครั้ง…');
          await sleep(2000);
          continue;
        }
        throw e;
      }
    }
    host = { session, peer, conns: new Map() };
    Net.role = 'host';
    peer.on('connection', acceptConnection);
    peer.on('disconnected', () => { if (host && !peer.destroyed) peer.reconnect(); });
    peer.on('error', (e) => { if (e.type === 'network' || e.type === 'server-error') Net.onStatus('สัญญาณจับคู่หลุด กำลังเชื่อมต่อใหม่…'); });
    // นาฬิกาเกม: เช็กหมดเวลา + อัปเดตสถานะออนไลน์ให้ทุกคน
    let lastSig = '';
    host.timer = setInterval(() => {
      const changed = Game.tick(host.session.room, Date.now());
      const sig = JSON.stringify(host.session.view(host.session.hostId).players.map((p) => p.connected));
      if (changed || sig !== lastSig) { lastSig = sig; broadcast(); }
    }, 500);
    broadcast();
  }

  function stopHosting() {
    if (!host) return;
    clearInterval(host.timer);
    for (const conn of host.conns.keys()) {
      try { conn.send({ t: 'gone', error: 'หัวห้องปิดห้องแล้ว' }); } catch { /* ignore */ }
    }
    const peer = host.peer;
    setTimeout(() => peer.destroy(), 300);
    host = null;
    localStorage.removeItem(HOST_KEY);
  }

  // =========================================================================
  // ผู้เล่น (client)
  // =========================================================================
  let client = null; // { peer, conn, code, token, pending: Map, ping, closing }
  let reqSeq = 0;

  function connectTo(code) {
    return new Promise((resolve, reject) => {
      const conn = client.peer.connect(PREFIX + code, { reliable: true });
      const t = setTimeout(() => { cleanup(); conn.close(); reject({ type: 'timeout' }); }, 12_000);
      const onPeerErr = (e) => { cleanup(); reject(e); };
      const cleanup = () => { clearTimeout(t); client.peer.off('error', onPeerErr); };
      client.peer.once('error', onPeerErr);
      conn.once('open', () => { cleanup(); resolve(conn); });
    });
  }

  function bindConn(conn) {
    client.conn = conn;
    conn.on('data', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'res') {
        const p = client.pending.get(msg.id);
        if (p) { client.pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg.result); }
      } else if (msg.t === 'state') Net.onState(msg.state);
      else if (msg.t === 'gone') { const c = client; endClient(); Net.onGone(msg.error, c.code); }
    });
    conn.on('close', () => { if (client && client.conn === conn && !client.closing) reconnect(); });
    conn.on('error', () => {});
  }

  function rawRequest(body) {
    return new Promise((resolve) => {
      if (!client || !client.conn || !client.conn.open) return resolve({ ok: false, error: 'ยังเชื่อมต่อหัวห้องไม่ได้ กำลังลองใหม่…' });
      const id = ++reqSeq;
      const timer = setTimeout(() => { client.pending.delete(id); resolve({ ok: false, error: 'หัวห้องไม่ตอบสนอง ลองใหม่อีกครั้ง' }); }, REQUEST_TIMEOUT);
      client.pending.set(id, { resolve, timer });
      client.conn.send({ t: 'req', id, body });
    });
  }

  async function startClient(code, joinBody) {
    endClient();
    let peer;
    try {
      peer = await openPeer();
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
    client = { peer, code, token: joinBody.token || null, pending: new Map(), closing: false };
    Net.role = 'client';
    peer.on('disconnected', () => { if (client && client.peer === peer && !peer.destroyed) peer.reconnect(); });
    try {
      bindConn(await connectTo(code));
    } catch (e) {
      endClient();
      return { ok: false, error: errText(e), gone: e.type === 'peer-unavailable' };
    }
    const r = await rawRequest({ action: 'join', ...joinBody });
    if (!r.ok) { endClient(); return r; }
    client.token = r.token;
    client.ping = setInterval(() => client && client.conn && client.conn.open && client.conn.send({ t: 'ping' }), 4000);
    return r;
  }

  let reconnecting = false;
  async function reconnect() {
    if (reconnecting || !client) return;
    reconnecting = true;
    const c = client;
    Net.onStatus('การเชื่อมต่อหลุด กำลังเชื่อมต่อใหม่…');
    const deadline = Date.now() + 90_000;
    let misses = 0;
    while (client === c && Date.now() < deadline) {
      try {
        if (c.peer.disconnected && !c.peer.destroyed) c.peer.reconnect();
        const conn = await connectTo(c.code);
        if (client !== c) { conn.close(); break; }
        bindConn(conn);
        const r = await rawRequest({ action: 'join', token: c.token });
        if (r.ok) { Net.onStatus('เชื่อมต่อได้แล้ว'); Net.onState(r.state); break; }
        if (r.gone) { endClient(); Net.onGone(r.error, c.code); break; }
        await sleep(2000);
      } catch (e) {
        if (e && e.type === 'peer-unavailable' && ++misses >= 8) {
          endClient();
          Net.onGone('หัวห้องออกจากเกมแล้ว ห้องนี้ปิดไปแล้ว', c.code);
          break;
        }
        await sleep(2000);
      }
    }
    if (client === c && (!c.conn || !c.conn.open)) { endClient(); Net.onGone('เชื่อมต่อหัวห้องไม่ได้ ห้องอาจปิดไปแล้ว', c.code); }
    reconnecting = false;
  }

  function endClient() {
    if (!client) return;
    const c = client;
    client = null;
    c.closing = true;
    clearInterval(c.ping);
    for (const p of c.pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'ยกเลิกแล้ว' }); }
    try { c.conn && c.conn.close(); } catch { /* ignore */ }
    setTimeout(() => c.peer.destroy(), 200);
  }

  // =========================================================================
  // API ที่หน้าเว็บเรียกใช้
  // =========================================================================
  Net.createRoom = async (body) => {
    stopHosting();
    endClient();
    let session;
    try {
      session = Game.HostSession.create(body);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    for (let i = 0; i < 3; i++) {
      try {
        await startHosting(session);
        return { ok: true, code: session.room.code, token: session.hostToken, host: true };
      } catch (e) {
        if (e.type !== 'unavailable-id') return { ok: false, error: errText(e) };
        session.room.code = Game.HostSession.create(body).room.code; // รหัสชนกัน สุ่มใหม่
      }
    }
    return { ok: false, error: 'สร้างห้องไม่สำเร็จ ลองใหม่อีกครั้ง' };
  };

  Net.joinRoom = (code, body) => startClient(String(code).trim().toUpperCase(), body);

  // กลับเข้าห้องเดิมหลังรีเฟรช
  Net.resume = async (sess) => {
    if (sess.host) {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(HOST_KEY)); } catch { /* ignore */ }
      if (!saved || saved.room.code !== sess.code || Date.now() - saved.savedAt > HOST_TTL) return { ok: false, gone: true, error: 'ห้องเดิมหมดอายุแล้ว' };
      try {
        await startHosting(new Game.HostSession(saved), { retries: 15 });
        return { ok: true };
      } catch (e) {
        return { ok: false, gone: true, error: errText(e) };
      }
    }
    return startClient(sess.code, { token: sess.token });
  };

  Net.request = async (action, data = {}) => {
    if (host) {
      const r = host.session.handle({ ...data, action, token: host.session.hostToken });
      if (r.ok) broadcast();
      return r;
    }
    if (client) return rawRequest({ ...data, action, token: client.token });
    return { ok: false, error: 'ยังไม่ได้อยู่ในห้อง', gone: true };
  };

  Net.leave = async () => {
    if (host) stopHosting();
    else if (client) {
      await rawRequest({ action: 'leave', token: client.token });
      endClient();
    }
    Net.role = null;
  };

  Net.isHost = () => !!host;
  Net.peerCount = () => (host ? [...host.conns.values()].filter(Boolean).length : 0);

  window.Net = Net;
})();
