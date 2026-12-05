// ที่เก็บข้อมูลห้อง: ใช้ Upstash Redis (REST) ถ้าตั้งค่า env ไว้ ไม่เช่นนั้นเก็บในหน่วยความจำ (สำหรับรันในเครื่อง)
const crypto = require('crypto');

const ROOM_TTL_S = 6 * 60 * 60; // ห้องหายเองหลังไม่มีความเคลื่อนไหว 6 ชั่วโมง
const LOCK_MS = 4000;

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const roomKey = (code) => `fw:room:${code}`;
const presenceKey = (code) => `fw:presence:${code}`;
const lockKey = (code) => `fw:lock:${code}`;

function memoryStore() {
  const rooms = new Map();
  const presence = new Map();
  return {
    kind: 'memory',
    async createRoom(room) {
      if (rooms.has(room.code)) return false;
      rooms.set(room.code, JSON.stringify(room));
      return true;
    },
    async read(code, touchId, now) {
      const raw = rooms.get(code);
      if (!raw) return { room: null, presence: {} };
      const pres = presence.get(code) || {};
      if (touchId) pres[touchId] = now;
      presence.set(code, pres);
      return { room: JSON.parse(raw), presence: { ...pres } };
    },
    // Node รันทีละคำสั่ง ไม่ต้องล็อกจริง แต่ใช้ลำดับ promise กันชนกันระหว่าง await
    async update(code, fn) {
      const raw = rooms.get(code);
      if (!raw) return { room: null };
      const room = JSON.parse(raw);
      const result = fn(room, { ...(presence.get(code) || {}) }); // fn เป็น sync จึงไม่มีคำขออื่นแทรกได้
      if (!room.players.length) {
        rooms.delete(code);
        presence.delete(code);
      } else rooms.set(code, JSON.stringify(room));
      return { room, result };
    },
  };
}

function redisStore(url, token) {
  async function cmd(args) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const body = await res.json();
    if (body.error) throw new Error(`Redis: ${body.error}`);
    return body.result;
  }
  async function pipeline(list) {
    const res = await fetch(`${url.replace(/\/$/, '')}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(list),
    });
    const body = await res.json();
    if (!Array.isArray(body)) throw new Error(`Redis: ${body.error || 'pipeline failed'}`);
    return body.map((x) => {
      if (x.error) throw new Error(`Redis: ${x.error}`);
      return x.result;
    });
  }
  const hashToObj = (arr) => {
    const o = {};
    for (let i = 0; arr && i < arr.length; i += 2) o[arr[i]] = Number(arr[i + 1]);
    return o;
  };

  return {
    kind: 'redis',
    async createRoom(room) {
      const ok = await cmd(['SET', roomKey(room.code), JSON.stringify(room), 'NX', 'EX', String(ROOM_TTL_S)]);
      return ok === 'OK';
    },
    async read(code, touchId, now) {
      const ops = [['GET', roomKey(code)]];
      if (touchId) ops.push(['HSET', presenceKey(code), touchId, String(now)], ['EXPIRE', presenceKey(code), String(ROOM_TTL_S)]);
      ops.push(['HGETALL', presenceKey(code)]);
      const out = await pipeline(ops);
      const raw = out[0];
      return { room: raw ? JSON.parse(raw) : null, presence: hashToObj(out[out.length - 1]) };
    },
    async update(code, fn) {
      const lock = crypto.randomBytes(8).toString('hex');
      let got = false;
      for (let i = 0; i < 60 && !got; i++) {
        got = (await cmd(['SET', lockKey(code), lock, 'NX', 'PX', String(LOCK_MS)])) === 'OK';
        if (!got) await sleep(40 + Math.random() * 40);
      }
      if (!got) throw new Error('ห้องกำลังยุ่ง ลองใหม่อีกครั้ง');
      try {
        const [raw, pres] = await pipeline([['GET', roomKey(code)], ['HGETALL', presenceKey(code)]]);
        if (!raw) return { room: null };
        const room = JSON.parse(raw);
        const result = await fn(room, hashToObj(pres));
        if (!room.players.length) await pipeline([['DEL', roomKey(code)], ['DEL', presenceKey(code)]]);
        else await cmd(['SET', roomKey(code), JSON.stringify(room), 'EX', String(ROOM_TTL_S)]);
        return { room, result };
      } finally {
        // ปลดล็อกเฉพาะเมื่อยังเป็นล็อกของเราอยู่
        await cmd(['EVAL', "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", '1', lockKey(code), lock]).catch(() => {});
      }
    },
  };
}

let store;
function getStore() {
  if (store) return store;
  if (REDIS_URL && REDIS_TOKEN) store = redisStore(REDIS_URL, REDIS_TOKEN);
  else if (process.env.VERCEL) {
    throw new Error('ยังไม่ได้เชื่อมฐานข้อมูล: เพิ่ม Upstash Redis ในหน้า Storage ของโปรเจกต์บน Vercel แล้ว Redeploy');
  } else store = memoryStore();
  return store;
}

module.exports = { getStore, memoryStore, redisStore };
