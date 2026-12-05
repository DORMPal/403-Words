/* 403 Words — การเชื่อมต่อผ่านตัวกลาง MQTT สาธารณะ (WebSocket)
 * หัวห้อง = เซิร์ฟเวอร์: เก็บสถานะเกมทั้งหมดในเบราว์เซอร์ของตัวเอง
 * ผู้เล่นส่งข้อความหาหัวห้องผ่านตัวกลาง MQTT ฟรี (ต่อได้ทุกเครือข่าย ไม่ต้องมีฐานข้อมูล)
 * ข้อความเข้ารหัส AES-GCM ด้วยกุญแจที่ได้จากรหัสห้อง ตัวกลางมองไม่เห็นเนื้อหา
 */
(function () {
  const DEFAULT_BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
  ];
  const HOST_KEY = 'fw_host'; // หัวห้องเก็บห้องไว้ เผื่อรีเฟรชหน้าแล้วกลับมาเปิดห้องต่อได้
  const HOST_TTL = 6 * 60 * 60 * 1000;
  const CONNECT_TIMEOUT = 8000;
  const REQUEST_TIMEOUT = 8000;
  const PING_MS = 3000;
  const HOST_SILENT_MS = 12_000; // ไม่ได้ยินหัวห้องนานเท่านี้ = หลุด
  const HOST_GONE_MS = 120_000; // ไม่ได้ยินหัวห้องนานเท่านี้ = ห้องปิด

  const Net = { onState: () => {}, onGone: () => {}, onStatus: () => {} };

  // ตั้งตัวกลางเองได้ด้วย ?mqtt=ws://host:port (ใช้ตอนทดสอบ, คั่นหลายตัวด้วย ,)
  function brokers() {
    const q = new URLSearchParams(location.search).get('mqtt');
    if (q) localStorage.setItem('fw_mqtt', q);
    const cfg = q || localStorage.getItem('fw_mqtt');
    return cfg ? cfg.split(',') : DEFAULT_BROKERS;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  const rid = () => hex(crypto.getRandomValues(new Uint8Array(8)));

  // ---------------------------------------------------------------- crypto / topics
  async function roomChannel(code) {
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(`403words:${code}`));
    const key = await crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const topicHash = hex(await crypto.subtle.digest('SHA-256', enc.encode(`403words-topic:${code}`))).slice(0, 32);
    return { key, base: `fw403/${topicHash}` };
  }
  async function seal(key, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv);
    out.set(ct, 12);
    return out;
  }
  async function open(key, payload) {
    try {
      const data = new Uint8Array(payload);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, key, data.slice(12));
      return JSON.parse(dec.decode(pt));
    } catch {
      return null; // ข้อความที่ไม่ใช่ของห้องนี้
    }
  }

  // ---------------------------------------------------------------- broker connections
  function connectBroker(url) {
    return mqtt.connect(url, {
      clientId: `fw403_${rid()}`,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 2000,
      connectTimeout: CONNECT_TIMEOUT,
      resubscribe: true,
    });
  }
  // รอจนต่อได้อย่างน้อย 1 ตัว
  function firstConnected(clients) {
    return new Promise((resolve, reject) => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; reject(new Error('timeout')); } }, CONNECT_TIMEOUT + 1000);
      clients.forEach((c) => c.once('connect', () => { if (!done) { done = true; clearTimeout(t); resolve(c); } }));
    });
  }
  const NO_NET = 'เชื่อมต่อตัวกลางไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วลองใหม่';

  // =========================================================================
  // หัวห้อง: ต่อทุกตัวกลางพร้อมกัน ผู้เล่นใช้ตัวไหนก็คุยกันได้
  // =========================================================================
  let host = null; // { session, ch, mqs, clients: Map<cid, {mq, playerId, seen}>, timer }

  function saveHost() {
    if (host) localStorage.setItem(HOST_KEY, JSON.stringify({ ...host.session.toJSON(), savedAt: Date.now() }));
  }

  async function sendTo(cid, msg) {
    const c = host && host.clients.get(cid);
    if (!c || !c.mq.connected) return;
    c.mq.publish(`${host.ch.base}/c/${cid}`, await seal(host.ch.key, msg), { qos: 0 });
  }

  function broadcast() {
    if (!host) return;
    const now = Date.now();
    const ids = new Set(host.session.room.players.map((p) => p.id));
    for (const [cid, c] of host.clients) {
      if (!c.playerId) continue;
      if (!ids.has(c.playerId)) {
        sendTo(cid, { t: 'gone', error: 'คุณถูกเชิญออกจากห้อง' });
        host.clients.delete(cid);
      } else sendTo(cid, { t: 'state', state: host.session.view(c.playerId, now) });
    }
    saveHost();
    Net.onState(host.session.view(host.session.hostId, now));
  }

  async function onHostMessage(mq, payload) {
    if (!host) return;
    const msg = await open(host.ch.key, payload);
    if (!host || !msg || !msg.from) return;
    const now = Date.now();
    let c = host.clients.get(msg.from);
    if (!c) host.clients.set(msg.from, (c = { mq, playerId: null, seen: now }));
    c.mq = mq; // ตอบกลับทางตัวกลางที่ผู้เล่นใช้อยู่
    c.seen = now;

    if (msg.t === 'ping') {
      const p = host.session.playerByToken(msg.token);
      if (!p) return sendTo(msg.from, { t: 'gone', error: 'คุณไม่ได้อยู่ในห้องนี้แล้ว' });
      host.session.touch(p.id, now);
      if (c.playerId !== p.id) { c.playerId = p.id; broadcast(); } // ผู้เล่นต่อกลับมา (หรือหัวห้องเพิ่งรีเฟรช)
      else sendTo(msg.from, { t: 'pong' });
      return;
    }
    if (msg.t !== 'req') return;
    const result = host.session.handle(msg.body || {}, now);
    if (result.playerId) {
      for (const [cid, other] of host.clients) if (cid !== msg.from && other.playerId === result.playerId) host.clients.delete(cid);
      c.playerId = result.left ? null : result.playerId;
    }
    await sendTo(msg.from, { t: 'res', id: msg.id, result });
    if (result.ok) broadcast();
  }

  async function startHosting(session) {
    const ch = await roomChannel(session.room.code);
    const mqs = brokers().map(connectBroker);
    try {
      await firstConnected(mqs);
    } catch {
      mqs.forEach((m) => m.end(true));
      throw new Error(NO_NET);
    }
    host = { session, ch, mqs, clients: new Map() };
    for (const mq of mqs) {
      mq.on('connect', () => mq.subscribe(`${ch.base}/h`, { qos: 0 }));
      if (mq.connected) mq.subscribe(`${ch.base}/h`, { qos: 0 });
      mq.on('message', (_topic, payload) => onHostMessage(mq, payload));
      mq.on('error', () => {});
    }
    // นาฬิกาเกม: เช็กหมดเวลา + สถานะออนไลน์ + ลบผู้เล่นที่เงียบไปนาน
    let lastSig = '';
    host.timer = setInterval(() => {
      if (!host) return;
      const now = Date.now();
      for (const [cid, c] of host.clients) {
        if (now - c.seen > 15_000 && c.playerId) host.session.offline(c.playerId);
        if (now - c.seen > 120_000) host.clients.delete(cid);
      }
      const changed = Game.tick(host.session.room, now);
      const sig = JSON.stringify(host.session.view(host.session.hostId, now).players.map((p) => p.connected));
      if (changed || sig !== lastSig) { lastSig = sig; broadcast(); }
      const online = mqs.some((m) => m.connected);
      if (!online && host.wasOnline) Net.onStatus('อินเทอร์เน็ตหลุด กำลังเชื่อมต่อใหม่…');
      if (online && host.wasOnline === false) Net.onStatus('เชื่อมต่อได้แล้ว');
      host.wasOnline = online;
    }, 1000);
    broadcast();
  }

  function stopHosting() {
    if (!host) return;
    const h = host;
    clearInterval(h.timer);
    Promise.all([...h.clients.keys()].map((cid) => sendTo(cid, { t: 'gone', error: 'หัวห้องปิดห้องแล้ว' })))
      .finally(() => setTimeout(() => h.mqs.forEach((m) => m.end()), 500));
    host = null;
    localStorage.removeItem(HOST_KEY);
  }

  // =========================================================================
  // ผู้เล่น
  // =========================================================================
  let client = null; // { cid, ch, mq, code, token, pending, lastHeard, timer }
  let reqSeq = 0;

  async function clientSend(msg) {
    if (!client || !client.mq.connected) return false;
    client.mq.publish(`${client.ch.base}/h`, await seal(client.ch.key, { ...msg, from: client.cid }), { qos: 0 });
    return true;
  }

  function request(body, timeout = REQUEST_TIMEOUT) {
    return new Promise(async (resolve) => {
      const id = ++reqSeq;
      const c = client;
      const timer = setTimeout(() => { c.pending.delete(id); resolve({ ok: false, timeout: true, error: 'หัวห้องไม่ตอบสนอง ลองใหม่อีกครั้ง' }); }, timeout);
      c.pending.set(id, { resolve, timer });
      if (!(await clientSend({ t: 'req', id, body }))) {
        clearTimeout(timer);
        c.pending.delete(id);
        resolve({ ok: false, error: 'ยังเชื่อมต่อไม่ได้ กำลังลองใหม่…' });
      }
    });
  }

  async function onClientMessage(payload) {
    const c = client;
    if (!c) return;
    const msg = await open(c.ch.key, payload);
    if (!msg || client !== c) return;
    c.lastHeard = Date.now();
    if (c.silent) { c.silent = false; Net.onStatus('เชื่อมต่อได้แล้ว'); }
    if (msg.t === 'res') {
      const p = c.pending.get(msg.id);
      if (p) { c.pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg.result); }
    } else if (msg.t === 'state') Net.onState(msg.state);
    else if (msg.t === 'gone') { endClient(); Net.onGone(msg.error); }
  }

  async function startClient(code, joinBody) {
    endClient();
    const ch = await roomChannel(code);
    const cid = rid();
    const mqs = brokers().map(connectBroker);
    let mq;
    try {
      mq = await firstConnected(mqs);
    } catch {
      mqs.forEach((m) => m.end(true));
      return { ok: false, error: NO_NET };
    }
    mqs.filter((m) => m !== mq).forEach((m) => m.end(true));
    client = { cid, ch, mq, code, token: null, pending: new Map(), lastHeard: Date.now(), silent: false };
    const inbox = `${ch.base}/c/${cid}`;
    await new Promise((r) => mq.subscribe(inbox, { qos: 0 }, r));
    mq.on('message', (_t, payload) => onClientMessage(payload));
    mq.on('error', () => {});

    // ส่งคำขอเข้าห้อง ลองซ้ำเผื่อข้อความแรกหาย
    let r;
    for (let i = 0; i < 2; i++) {
      r = await request({ action: 'join', ...joinBody }, 6000);
      if (!r.timeout) break;
    }
    if (!r.ok) {
      endClient();
      if (r.timeout) return { ok: false, gone: true, error: 'ไม่พบห้องนี้ (ตรวจสอบรหัส หรือหัวห้องอาจปิดเกมไปแล้ว)' };
      return r;
    }
    client.token = r.token;
    // ping บอกหัวห้องว่ายังอยู่ และตรวจว่าหัวห้องยังอยู่
    client.timer = setInterval(() => {
      const c = client;
      if (!c) return;
      clientSend({ t: 'ping', token: c.token });
      const quiet = Date.now() - c.lastHeard;
      if (quiet > HOST_SILENT_MS && !c.silent) { c.silent = true; Net.onStatus('ขาดการติดต่อหัวห้อง กำลังรอ…'); }
      if (quiet > HOST_GONE_MS) { endClient(); Net.onGone('ติดต่อหัวห้องไม่ได้ ห้องนี้อาจปิดไปแล้ว'); }
    }, PING_MS);
    return r;
  }

  function endClient() {
    if (!client) return;
    const c = client;
    client = null;
    clearInterval(c.timer);
    for (const p of c.pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'ยกเลิกแล้ว' }); }
    setTimeout(() => c.mq.end(), 300);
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
    try {
      await startHosting(session);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    return { ok: true, code: session.room.code, token: session.hostToken, host: true };
  };

  Net.joinRoom = (code, body) => startClient(String(code).trim().toUpperCase(), body);

  // กลับเข้าห้องเดิมหลังรีเฟรช
  Net.resume = async (sess) => {
    if (sess.host) {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(HOST_KEY)); } catch { /* ignore */ }
      if (!saved || saved.room.code !== sess.code || Date.now() - saved.savedAt > HOST_TTL) return { ok: false, gone: true, error: 'ห้องเดิมหมดอายุแล้ว' };
      try {
        await startHosting(new Game.HostSession(saved));
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e.message };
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
    if (client) return request({ ...data, action, token: client.token });
    return { ok: false, error: 'ยังไม่ได้อยู่ในห้อง', gone: true };
  };

  Net.leave = async () => {
    if (host) stopHosting();
    else if (client) {
      await request({ action: 'leave', token: client.token }, 3000);
      endClient();
    }
  };

  Net.isHost = () => !!host;
  Net.peerCount = () => (host ? [...host.clients.values()].filter((c) => c.playerId).length : 0);

  window.Net = Net;
})();
