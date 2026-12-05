// API เดียว: POST /api/game { action, code, token, ...ข้อมูล } ใช้ได้ทั้งบน Vercel และเซิร์ฟเวอร์ Node ธรรมดา
const game = require('./game');
const { getStore } = require('./store');

const out = (status, body) => ({ status, body });
const normCode = (c) => String(c || '').trim().toUpperCase().slice(0, 8);

async function handle(body = {}, now = Date.now()) {
  let store;
  try {
    store = getStore();
  } catch (e) {
    return out(500, { ok: false, error: e.message });
  }
  const { action } = body;
  try {
    if (action === 'meta') return out(200, { ok: true, meta: game.META });

    if (action === 'create') {
      for (let i = 0; i < 5; i++) {
        const { room, player } = game.createRoom(body, now);
        if (await store.createRoom(room)) {
          const { presence } = await store.read(room.code, player.id, now);
          return out(200, { ok: true, code: room.code, token: player.token, state: game.viewFor(room, player.id, presence, now) });
        }
      }
      return out(500, { ok: false, error: 'สร้างห้องไม่สำเร็จ ลองใหม่อีกครั้ง' });
    }

    const code = normCode(body.code);
    if (!code) return out(400, { ok: false, error: 'กรุณาใส่รหัสห้อง' });

    if (action === 'join') {
      let player;
      const { room } = await store.update(code, (room) => {
        player = (body.token && room.players.find((p) => p.token === body.token)) || game.joinRoom(room, body);
      });
      if (!room) return out(404, { ok: false, error: 'ไม่พบห้องนี้ ตรวจสอบรหัสอีกครั้ง', gone: true });
      const { presence } = await store.read(code, player.id, now);
      return out(200, { ok: true, code, token: player.token, state: game.viewFor(room, player.id, presence, now) });
    }

    // ทุก action ที่เหลือต้องเป็นผู้เล่นในห้อง (ยืนยันตัวด้วย token)
    let { room, presence } = await store.read(code, null, now);
    const findMe = (r) => r && body.token && r.players.find((p) => p.token === body.token);
    let me = findMe(room);
    if (!room || !me) return out(404, { ok: false, error: room ? 'คุณไม่ได้อยู่ในห้องนี้แล้ว' : 'ห้องนี้ปิดไปแล้ว', gone: true });

    if (action === 'state') {
      ({ room, presence } = await store.read(code, me.id, now));
      if (!room) return out(404, { ok: false, error: 'ห้องนี้ปิดไปแล้ว', gone: true });
      // หมดเวลา / หัวห้องหลุด → บันทึกสถานะใหม่ (ต้องล็อกก่อนเขียน)
      if (game.tick(room, presence, now, true)) {
        const res = await store.update(code, (r, p) => game.tick(r, p, now));
        if (res.room) room = res.room;
      }
    } else {
      const fn = game.actions[action];
      if (!fn) return out(400, { ok: false, error: 'คำสั่งไม่ถูกต้อง' });
      const res = await store.update(code, (r, p) => {
        game.tick(r, p, now);
        const meNow = findMe(r);
        if (!meNow) throw new game.GameError('คุณไม่ได้อยู่ในห้องนี้แล้ว', 'gone');
        fn(r, meNow, body, { presence: p, now });
        presence = p;
      });
      room = res.room;
      if (action === 'leave') return out(200, { ok: true, left: true });
      if (!room) return out(404, { ok: false, error: 'ห้องนี้ปิดไปแล้ว', gone: true });
    }
    me = room.players.find((p) => p.id === me.id);
    if (!me) return out(404, { ok: false, error: 'คุณไม่ได้อยู่ในห้องนี้แล้ว', gone: true });
    return out(200, { ok: true, state: game.viewFor(room, me.id, presence, now) });
  } catch (e) {
    if (e instanceof game.GameError) return out(e.code === 'gone' ? 404 : 400, { ok: false, error: e.message, gone: e.code === 'gone' || undefined });
    console.error(e);
    return out(500, { ok: false, error: 'เซิร์ฟเวอร์ขัดข้อง ลองใหม่อีกครั้ง' });
  }
}

module.exports = { handle };
