const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { CATEGORY_LIST, poolFor, pickWord } = require('./words');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

// ---------------------------------------------------------------------------
// การตั้งค่าเกม
// ---------------------------------------------------------------------------
const MODES = [
  {
    id: 'classic',
    name: 'คลาสสิก',
    desc: 'พูดคำบนหัวตัวเองแล้วตายทันที คนที่รอดจนหมดเวลาได้ทายคำตัวเอง',
  },
  {
    id: 'respawn',
    name: 'เกิดใหม่',
    desc: 'ตายแล้วได้คำใหม่เล่นต่อทันที แข่งกันฆ่าให้มากที่สุดจนหมดเวลา',
  },
  {
    id: 'team',
    name: 'แบ่งทีม',
    desc: 'แบ่งเป็นทีมแดง/ทีมฟ้า กติกาแบบคลาสสิก รวมคะแนนเป็นทีม ฆ่าเพื่อนร่วมทีมโดนหักคะแนน',
  },
];

// คะแนนตามกติกามาตรฐานของเกมคำต้องห้าม (ปรับได้ตอนสร้างห้อง)
const DEFAULT_POINTS = {
  kill: 1, // ทำให้คนอื่นพูดคำของเขา
  selfKill: -1, // พูดคำตัวเองออกมาเอง (ฆ่าตัวตาย) / ฆ่าเพื่อนร่วมทีม
  killed: 0, // ถูกคนอื่นฆ่า
  survive: 1, // รอดจนหมดเวลา (เฉพาะโหมดคลาสสิก/ทีม)
  guessRight: 2, // ทายคำบนหัวตัวเองถูก
  guessWrong: 0, // ทายผิด
};

const TEAMS = ['red', 'blue'];
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 20;
const LOBBY_GRACE_MS = 60_000;
const EMPTY_ROOM_MS = 10 * 60_000;

const rooms = new Map();
// timer ไม่ต้องค้างโปรเซสไว้ (เซิร์ฟเวอร์ HTTP ทำหน้าที่นั้นอยู่แล้ว)
const later = (fn, ms) => setTimeout(fn, ms).unref();

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 5 }, () => chars[crypto.randomInt(chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

const makeId = () => crypto.randomBytes(8).toString('hex');
const clampInt = (v, min, max, def) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 20);

function sanitizeSettings(input = {}, prev = {}) {
  const s = { ...prev, ...input };
  const pts = { ...DEFAULT_POINTS, ...(prev.points || {}), ...(input.points || {}) };
  for (const k of Object.keys(DEFAULT_POINTS)) pts[k] = clampInt(pts[k], -10, 10, DEFAULT_POINTS[k]);
  const customWords = (Array.isArray(s.customWords) ? s.customWords : String(s.customWords || '').split(/[\n,]/))
    .map((w) => String(w).trim().slice(0, 30))
    .filter(Boolean)
    .slice(0, 300);
  return {
    mode: MODES.some((m) => m.id === s.mode) ? s.mode : 'classic',
    category: CATEGORY_LIST.some((c) => c.id === s.category) ? s.category : 'daily',
    duration: clampInt(s.duration, 30, 60 * 60, 5 * 60), // วินาที
    customWords,
    points: pts,
  };
}

// ---------------------------------------------------------------------------
// ตรรกะของรอบเกม
// ---------------------------------------------------------------------------
function connectedPlayers(room) {
  return [...room.players.values()].filter((p) => p.connected);
}

function startRound(room) {
  const { settings } = room;
  const pool = poolFor(settings.category, settings.customWords);
  if (!pool.length) throw new Error('ยังไม่มีคำในคลัง กรุณาเพิ่มคำเอง');
  const players = [...room.players.values()];
  if (players.length < MIN_PLAYERS) throw new Error(`ต้องมีผู้เล่นอย่างน้อย ${MIN_PLAYERS} คน`);

  if (settings.mode === 'team') {
    for (const p of players) if (!TEAMS.includes(p.team)) p.team = null;
    // คนที่ยังไม่เลือกทีมจะถูกจับลงทีมที่คนน้อยกว่า
    for (const p of players.filter((x) => !x.team)) {
      const count = (t) => players.filter((x) => x.team === t).length;
      p.team = count('red') <= count('blue') ? 'red' : 'blue';
    }
    if (!TEAMS.every((t) => players.some((p) => p.team === t))) {
      throw new Error('โหมดทีมต้องมีผู้เล่นทั้งทีมแดงและทีมฟ้า');
    }
  }

  const used = new Set();
  const round = {
    number: (room.round?.number || 0) + 1,
    startedAt: Date.now(),
    endsAt: Date.now() + settings.duration * 1000,
    pool,
    used,
    words: {},
    alive: {},
    guesses: {},
    events: [],
    scores: null,
    participants: players.map((p) => p.id),
  };
  for (const p of players) {
    round.words[p.id] = pickWord(pool, used);
    round.alive[p.id] = true;
  }
  room.round = round;
  room.state = 'playing';
  clearTimeout(room.timer);
  room.timer = later(() => endPlaying(room, 'timeup'), settings.duration * 1000);
}

function endPlaying(room, reason) {
  if (room.state !== 'playing') return;
  clearTimeout(room.timer);
  room.round.endedReason = reason;
  room.round.endedAt = Date.now();
  const survivors = room.round.participants.filter((id) => room.round.alive[id]);
  room.state = 'guessing';
  if (!survivors.length) finishRound(room);
  broadcast(room);
}

function survivorsOf(room) {
  return room.round.participants.filter((id) => room.round.alive[id]);
}

// โหมดคลาสสิกจบเมื่อเหลือคนรอด 1 คน, โหมดทีมจบเมื่อเหลือทีมเดียว, โหมดเกิดใหม่เล่นจนหมดเวลา
function shouldEndEarly(room) {
  if (room.settings.mode === 'respawn') return false;
  const alive = survivorsOf(room);
  if (room.settings.mode === 'team') return new Set(alive.map((id) => room.players.get(id)?.team)).size <= 1;
  return alive.length <= 1;
}

function computeScores(room) {
  const { round, settings } = room;
  const pts = settings.points;
  const scores = {};
  const stats = {};
  for (const id of round.participants) {
    scores[id] = 0;
    stats[id] = { kills: 0, deaths: 0, selfKills: 0, teamKills: 0, survived: false, guess: null };
  }
  for (const e of round.events) {
    stats[e.victim].deaths++;
    if (e.killer === e.victim) {
      stats[e.victim].selfKills++;
      scores[e.victim] += pts.selfKill;
    } else {
      scores[e.victim] += pts.killed;
      const killer = room.players.get(e.killer);
      const victim = room.players.get(e.victim);
      if (settings.mode === 'team' && killer && victim && killer.team === victim.team) {
        stats[e.killer].teamKills++;
        scores[e.killer] += pts.selfKill;
      } else if (stats[e.killer]) {
        stats[e.killer].kills++;
        scores[e.killer] += pts.kill;
      }
    }
  }
  for (const id of round.participants) {
    if (round.alive[id]) {
      stats[id].survived = true;
      if (settings.mode !== 'respawn') scores[id] += pts.survive;
    }
    const g = round.guesses[id];
    stats[id].guess = g === undefined ? null : g;
    if (g === true) scores[id] += pts.guessRight;
    if (g === false) scores[id] += pts.guessWrong;
  }
  return { scores, stats };
}

function finishRound(room) {
  if (room.state === 'results') return;
  clearTimeout(room.timer);
  const { scores, stats } = computeScores(room);
  room.round.scores = scores;
  room.round.stats = stats;
  for (const [id, sc] of Object.entries(scores)) {
    const p = room.players.get(id);
    if (p) p.total += sc;
  }
  room.state = 'results';
}

// ---------------------------------------------------------------------------
// ส่งสถานะให้ผู้เล่นแต่ละคน (ซ่อนคำบนหัวของตัวเอง)
// ---------------------------------------------------------------------------
function viewFor(room, meId) {
  const r = room.round;
  const inRound = r && room.state !== 'lobby';
  const live = inRound ? computeScores(room) : null;
  const players = [...room.players.values()].map((p) => {
    const part = inRound && r.participants.includes(p.id);
    let word = null;
    if (part) {
      const canSee =
        p.id !== meId ||
        room.state === 'results' ||
        (room.state === 'guessing' && r.guesses[p.id] !== undefined) ||
        (!r.alive[p.id] && room.settings.mode !== 'respawn');
      word = canSee ? r.words[p.id] : null;
    }
    return {
      id: p.id,
      name: p.name,
      connected: p.connected,
      team: p.team,
      total: p.total,
      playing: !!part,
      alive: part ? r.alive[p.id] : null,
      word,
      guess: part && r.guesses[p.id] !== undefined ? r.guesses[p.id] : null,
      roundScore: part ? (r.scores ? r.scores[p.id] : live.scores[p.id]) : null,
      stats: part ? (r.stats || live.stats)[p.id] : null,
    };
  });
  return {
    code: room.code,
    me: meId,
    hostId: room.hostId,
    state: room.state,
    settings: room.settings,
    players,
    serverNow: Date.now(),
    round: inRound
      ? {
          number: r.number,
          endsAt: r.endsAt,
          endedReason: r.endedReason || null,
          events: r.events.map((e) => ({
            ...e,
            // ในโหมดเกิดใหม่ คำใหม่ของผู้ตายต้องไม่ถูกเปิดเผยให้เขาเห็น
            newWord: e.victim === meId && room.state === 'playing' ? null : e.newWord,
          })),
        }
      : null,
  };
}

function broadcast(room) {
  for (const p of room.players.values()) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', viewFor(room, p.id));
  }
}

function ensureHost(room) {
  const host = room.players.get(room.hostId);
  if (host && host.connected) return;
  const next = connectedPlayers(room)[0];
  if (next) room.hostId = next.id;
}

function removePlayer(room, id) {
  room.players.delete(id);
  if (room.round) {
    room.round.participants = room.round.participants.filter((x) => x !== id);
    room.round.events = room.round.events.filter((e) => e.victim !== id && e.killer !== id);
  }
  if (!room.players.size) return deleteRoom(room);
  ensureHost(room);
  if (room.state === 'playing' && shouldEndEarly(room)) {
    endPlaying(room, 'lastone');
  } else if (room.state === 'guessing' && survivorsOf(room).every((x) => room.round.guesses[x] !== undefined)) {
    finishRound(room);
  }
  broadcast(room);
}

function deleteRoom(room) {
  clearTimeout(room.timer);
  clearTimeout(room.emptyTimer);
  rooms.delete(room.code);
}

// ---------------------------------------------------------------------------
// Socket events
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
  let room = null;
  let me = null;

  const fail = (cb, msg) => cb && cb({ ok: false, error: msg });
  const isHost = () => room && room.hostId === me;
  const attach = (r, p) => {
    room = r;
    me = p.id;
    p.socketId = socket.id;
    p.connected = true;
    clearTimeout(p.leaveTimer);
    clearTimeout(r.emptyTimer);
    socket.join(r.code);
    ensureHost(r);
  };

  socket.emit('meta', { modes: MODES, categories: CATEGORY_LIST, defaultPoints: DEFAULT_POINTS });

  socket.on('create', (data = {}, cb) => {
    const name = cleanName(data.name);
    if (!name) return fail(cb, 'กรุณาใส่ชื่อ');
    const settings = sanitizeSettings(data.settings);
    if (settings.category === 'custom' && settings.customWords.length < 1) return fail(cb, 'กรุณาใส่คำที่ต้องการใช้');
    const r = { code: makeCode(), players: new Map(), settings, state: 'lobby', round: null, hostId: null };
    const p = { id: makeId(), name, total: 0, team: null, connected: true };
    r.players.set(p.id, p);
    r.hostId = p.id;
    rooms.set(r.code, r);
    attach(r, p);
    cb && cb({ ok: true, code: r.code, playerId: p.id });
    broadcast(r);
  });

  socket.on('join', (data = {}, cb) => {
    const r = rooms.get(String(data.code || '').trim().toUpperCase());
    if (!r) return fail(cb, 'ไม่พบห้องนี้ ตรวจสอบรหัสอีกครั้ง');
    // กลับเข้าห้องเดิม (เช่น รีเฟรชหน้า หรือเน็ตหลุด)
    const existing = data.playerId && r.players.get(data.playerId);
    if (existing) {
      attach(r, existing);
      cb && cb({ ok: true, code: r.code, playerId: existing.id });
      return broadcast(r);
    }
    const name = cleanName(data.name);
    if (!name) return fail(cb, 'กรุณาใส่ชื่อ');
    if (r.state !== 'lobby') return fail(cb, 'ห้องนี้กำลังเล่นอยู่ รอจบรอบก่อนแล้วค่อยเข้าใหม่');
    if (r.players.size >= MAX_PLAYERS) return fail(cb, 'ห้องเต็มแล้ว');
    if ([...r.players.values()].some((p) => p.name === name)) return fail(cb, 'ชื่อนี้มีคนใช้แล้วในห้อง');
    const p = { id: makeId(), name, total: 0, team: null, connected: true };
    r.players.set(p.id, p);
    attach(r, p);
    cb && cb({ ok: true, code: r.code, playerId: p.id });
    broadcast(r);
  });

  socket.on('leave', () => {
    if (!room) return;
    const r = room;
    socket.leave(r.code);
    room = null;
    removePlayer(r, me);
  });

  socket.on('updateSettings', (data = {}, cb) => {
    if (!isHost() || room.state !== 'lobby') return fail(cb, 'เฉพาะหัวห้องที่แก้ไขได้ในล็อบบี้');
    room.settings = sanitizeSettings(data, room.settings);
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('setTeam', ({ playerId, team } = {}) => {
    if (!room || room.state !== 'lobby') return;
    const target = playerId && isHost() ? playerId : me;
    const p = room.players.get(target);
    if (!p) return;
    p.team = TEAMS.includes(team) ? team : null;
    broadcast(room);
  });

  socket.on('shuffleTeams', () => {
    if (!isHost() || room.state !== 'lobby') return;
    const ps = [...room.players.values()].sort(() => Math.random() - 0.5);
    ps.forEach((p, i) => (p.team = TEAMS[i % 2]));
    broadcast(room);
  });

  socket.on('kick', ({ playerId } = {}) => {
    if (!isHost() || playerId === me || !room.players.has(playerId)) return;
    const p = room.players.get(playerId);
    if (p.socketId) io.to(p.socketId).emit('kicked');
    removePlayer(room, playerId);
  });

  socket.on('start', (_d, cb) => {
    if (!isHost() || room.state !== 'lobby') return fail(cb, 'เฉพาะหัวห้องที่เริ่มเกมได้');
    try {
      startRound(room);
    } catch (e) {
      return fail(cb, e.message);
    }
    cb && cb({ ok: true });
    broadcast(room);
  });

  // รายงานว่ามีคนพูดคำบนหัวตัวเอง: killer = คนที่ทำให้พูด, killer === victim = ฆ่าตัวตาย
  socket.on('kill', ({ victim, killer } = {}, cb) => {
    if (!room || room.state !== 'playing') return fail(cb, 'ไม่ได้อยู่ระหว่างเล่น');
    const r = room.round;
    if (!r.participants.includes(victim) || !r.participants.includes(killer)) return fail(cb, 'ข้อมูลไม่ถูกต้อง');
    if (!r.alive[victim]) return fail(cb, 'ผู้เล่นคนนี้ตายไปแล้ว');
    const event = { id: makeId(), victim, killer, word: r.words[victim], by: me, at: Date.now() };
    if (room.settings.mode === 'respawn') {
      event.newWord = pickWord(r.pool, r.used);
      r.words[victim] = event.newWord;
    } else {
      r.alive[victim] = false;
    }
    r.events.push(event);
    cb && cb({ ok: true });
    if (shouldEndEarly(room)) return endPlaying(room, 'lastone');
    broadcast(room);
  });

  // ยกเลิกการตาย (กรณีกดผิด) — หัวห้องหรือคนที่กดรายงานเท่านั้น
  socket.on('undoKill', ({ eventId } = {}, cb) => {
    if (!room || room.state !== 'playing') return fail(cb, 'ยกเลิกได้เฉพาะระหว่างเล่น');
    const r = room.round;
    const idx = r.events.findIndex((e) => e.id === eventId);
    if (idx < 0) return fail(cb, 'ไม่พบรายการนี้');
    const e = r.events[idx];
    if (!isHost() && e.by !== me) return fail(cb, 'เฉพาะหัวห้องหรือคนที่กดเท่านั้น');
    if (room.settings.mode === 'respawn') {
      if (r.events.slice(idx + 1).some((x) => x.victim === e.victim)) return fail(cb, 'ต้องยกเลิกรายการหลังสุดของคนนี้ก่อน');
      r.words[e.victim] = e.word;
    } else {
      r.alive[e.victim] = true;
    }
    r.events.splice(idx, 1);
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('endRound', () => {
    if (!isHost()) return;
    if (room.state === 'playing') endPlaying(room, 'host');
    else if (room.state === 'guessing') {
      finishRound(room);
      broadcast(room);
    }
  });

  socket.on('addTime', ({ seconds } = {}) => {
    if (!isHost() || room.state !== 'playing') return;
    const add = clampInt(seconds, -600, 600, 60) * 1000;
    const r = room.round;
    r.endsAt = Math.max(Date.now() + 5000, r.endsAt + add);
    clearTimeout(room.timer);
    room.timer = later(() => endPlaying(room, 'timeup'), r.endsAt - Date.now());
    broadcast(room);
  });

  // หมดเวลา: ผู้รอดชีวิตกดว่าทายคำตัวเองถูกหรือไม่ (เจ้าตัวหรือหัวห้องกดแทนได้)
  socket.on('guess', ({ playerId, correct } = {}, cb) => {
    if (!room || room.state !== 'guessing') return fail(cb, 'ยังไม่ถึงช่วงทายคำ');
    const target = playerId || me;
    if (target !== me && !isHost()) return fail(cb, 'กดได้เฉพาะของตัวเอง');
    if (!room.round.alive[target]) return fail(cb, 'ผู้เล่นคนนี้ไม่ได้รอดจนจบ');
    room.round.guesses[target] = !!correct;
    cb && cb({ ok: true });
    if (survivorsOf(room).every((id) => room.round.guesses[id] !== undefined)) finishRound(room);
    broadcast(room);
  });

  socket.on('backToLobby', () => {
    if (!isHost() || room.state !== 'results') return;
    room.state = 'lobby';
    broadcast(room);
  });

  socket.on('resetScores', () => {
    if (!isHost() || room.state !== 'lobby') return;
    for (const p of room.players.values()) p.total = 0;
    broadcast(room);
  });

  socket.on('disconnect', () => {
    if (!room) return;
    const r = room;
    const p = r.players.get(me);
    if (!p || p.socketId !== socket.id) return;
    p.connected = false;
    ensureHost(r);
    if (r.state === 'lobby') {
      p.leaveTimer = later(() => r.players.get(p.id) === p && !p.connected && removePlayer(r, p.id), LOBBY_GRACE_MS);
    }
    if (!connectedPlayers(r).length) r.emptyTimer = later(() => deleteRoom(r), EMPTY_ROOM_MS);
    broadcast(r);
  });
});

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  server.listen(PORT, () => console.log(`403 Words พร้อมเล่นที่ http://localhost:${PORT}`));
}
module.exports = { server, io, rooms, computeScores, DEFAULT_POINTS };
