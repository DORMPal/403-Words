(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./words.js'));
  else root.Game = factory(root.Words);
})(typeof self !== 'undefined' ? self : this, function (Words) {
  // ตรรกะเกมคำต้องห้าม: รันในเบราว์เซอร์ของหัวห้อง (และใน Node สำหรับทดสอบ)
  const { CATEGORY_LIST, poolFor, pickWord } = Words;
  const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
  const randomInt = (n) => globalThis.crypto.getRandomValues(new Uint32Array(1))[0] % n;

  const MODES = [
    { id: 'classic', name: 'คลาสสิก', desc: 'พูดคำบนหัวตัวเองแล้วตายทันที คนที่รอดจนหมดเวลาได้ทายคำตัวเอง' },
    { id: 'respawn', name: 'เกิดใหม่', desc: 'ตายแล้วได้คำใหม่เล่นต่อทันที แข่งกันฆ่าให้มากที่สุดจนหมดเวลา' },
    { id: 'team', name: 'แบ่งทีม', desc: 'แบ่งเป็นทีมแดง/ทีมฟ้า กติกาแบบคลาสสิก รวมคะแนนเป็นทีม ฆ่าเพื่อนร่วมทีมโดนหักคะแนน' },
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
  const OFFLINE_MS = 12_000; // ไม่ได้ติดต่อมาเกินนี้ = ออฟไลน์

  class GameError extends Error {
    constructor(message, code = 'bad_request') {
      super(message);
      this.code = code;
    }
  }
  const fail = (msg, code) => { throw new GameError(msg, code); };

  const makeId = (bytes = 8) => Array.from(randomBytes(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
  function makeCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    return Array.from({ length: 5 }, () => chars[randomInt(chars.length)]).join('');
  }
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

  const getPlayer = (room, id) => room.players.find((p) => p.id === id);
  const isHost = (room, player) => room.hostId === player.id;
  const requireHost = (room, player, msg = 'เฉพาะหัวห้องเท่านั้น') => { if (!isHost(room, player)) fail(msg, 'forbidden'); };
  const survivorsOf = (room) => room.round.participants.filter((id) => room.round.alive[id]);

  // โหมดคลาสสิกจบเมื่อเหลือคนรอด 1 คน, โหมดทีมจบเมื่อเหลือทีมเดียว, โหมดเกิดใหม่เล่นจนหมดเวลา
  function shouldEndEarly(room) {
    if (room.settings.mode === 'respawn') return false;
    const alive = survivorsOf(room);
    if (room.settings.mode === 'team') return new Set(alive.map((id) => getPlayer(room, id)?.team)).size <= 1;
    return alive.length <= 1;
  }

  // ---------------------------------------------------------------------------
  // สร้าง/เข้าห้อง
  // ---------------------------------------------------------------------------
  function newPlayer(name) {
    return { id: makeId(), token: makeId(16), name, total: 0, team: null };
  }

  function createRoom({ name, settings }, now = Date.now()) {
    name = cleanName(name);
    if (!name) fail('กรุณาใส่ชื่อ');
    const s = sanitizeSettings(settings);
    if (s.category === 'custom' && !s.customWords.length) fail('กรุณาใส่คำที่ต้องการใช้');
    const player = newPlayer(name);
    const room = { code: makeCode(), hostId: player.id, state: 'lobby', settings: s, players: [player], round: null, createdAt: now };
    return { room, player };
  }

  function joinRoom(room, { name }) {
    name = cleanName(name);
    if (!name) fail('กรุณาใส่ชื่อ');
    if (room.state !== 'lobby') fail('ห้องนี้กำลังเล่นอยู่ รอจบรอบก่อนแล้วค่อยเข้าใหม่');
    if (room.players.length >= MAX_PLAYERS) fail('ห้องเต็มแล้ว');
    if (room.players.some((p) => p.name === name)) fail('ชื่อนี้มีคนใช้แล้วในห้อง');
    const player = newPlayer(name);
    room.players.push(player);
    return player;
  }

  function removePlayer(room, id, presence = {}, now = Date.now()) {
    room.players = room.players.filter((p) => p.id !== id);
    if (!room.players.length) return;
    if (room.round) {
      room.round.participants = room.round.participants.filter((x) => x !== id);
      room.round.events = room.round.events.filter((e) => e.victim !== id && e.killer !== id);
    }
    if (room.hostId === id) {
      const online = room.players.find((p) => now - (presence[p.id] || 0) < OFFLINE_MS);
      room.hostId = (online || room.players[0]).id;
    }
    if (room.state === 'playing' && shouldEndEarly(room)) endPlaying(room, 'lastone', now);
    else if (room.state === 'guessing' && survivorsOf(room).every((x) => room.round.guesses[x] !== undefined)) finishRound(room);
  }

  // ---------------------------------------------------------------------------
  // รอบเกม
  // ---------------------------------------------------------------------------
  function startRound(room, now = Date.now()) {
    const { settings } = room;
    const pool = poolFor(settings.category, settings.customWords);
    if (!pool.length) fail('ยังไม่มีคำในคลัง กรุณาเพิ่มคำเอง');
    const players = room.players;
    if (players.length < MIN_PLAYERS) fail(`ต้องมีผู้เล่นอย่างน้อย ${MIN_PLAYERS} คน`);

    if (settings.mode === 'team') {
      for (const p of players) if (!TEAMS.includes(p.team)) p.team = null;
      // คนที่ยังไม่เลือกทีมจะถูกจับลงทีมที่คนน้อยกว่า
      for (const p of players.filter((x) => !x.team)) {
        const count = (t) => players.filter((x) => x.team === t).length;
        p.team = count('red') <= count('blue') ? 'red' : 'blue';
      }
      if (!TEAMS.every((t) => players.some((p) => p.team === t))) fail('โหมดทีมต้องมีผู้เล่นทั้งทีมแดงและทีมฟ้า');
    }

    const used = new Set();
    const round = {
      number: (room.round?.number || 0) + 1,
      startedAt: now,
      endsAt: now + settings.duration * 1000,
      words: {},
      alive: {},
      guesses: {},
      events: [],
      scores: null,
      stats: null,
      endedReason: null,
      participants: players.map((p) => p.id),
      used: [],
    };
    for (const p of players) {
      round.words[p.id] = pickWord(pool, used);
      round.alive[p.id] = true;
    }
    round.used = [...used];
    room.round = round;
    room.state = 'playing';
  }

  function endPlaying(room, reason, now = Date.now()) {
    if (room.state !== 'playing') return;
    room.round.endedReason = reason;
    room.round.endedAt = now;
    room.state = 'guessing';
    if (!survivorsOf(room).length) finishRound(room);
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
      if (!stats[e.victim]) continue;
      stats[e.victim].deaths++;
      if (e.killer === e.victim) {
        stats[e.victim].selfKills++;
        scores[e.victim] += pts.selfKill;
        continue;
      }
      scores[e.victim] += pts.killed;
      if (!stats[e.killer]) continue;
      const killer = getPlayer(room, e.killer);
      const victim = getPlayer(room, e.victim);
      if (settings.mode === 'team' && killer && victim && killer.team === victim.team) {
        stats[e.killer].teamKills++;
        scores[e.killer] += pts.selfKill;
      } else {
        stats[e.killer].kills++;
        scores[e.killer] += pts.kill;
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
    const { scores, stats } = computeScores(room);
    room.round.scores = scores;
    room.round.stats = stats;
    for (const [id, sc] of Object.entries(scores)) {
      const p = getPlayer(room, id);
      if (p) p.total += sc;
    }
    room.state = 'results';
  }

  // หมดเวลาแล้วหรือยัง; คืน true ถ้ามีการเปลี่ยนแปลง
  function tick(room, now = Date.now()) {
    if (room.state === 'playing' && now >= room.round.endsAt) {
      endPlaying(room, 'timeup', now);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // การกระทำของผู้เล่น: actions[name](room, player, data, ctx)
  // ---------------------------------------------------------------------------
  const actions = {
    leave(room, player, _d, { presence, now }) {
      if (isHost(room, player)) fail('หัวห้องต้องกดปิดห้องแทน');
      removePlayer(room, player.id, presence, now);
    },

    updateSettings(room, player, data) {
      requireHost(room, player, 'เฉพาะหัวห้องที่แก้ไขได้');
      if (room.state !== 'lobby') fail('แก้ไขได้เฉพาะในล็อบบี้');
      room.settings = sanitizeSettings(data.settings, room.settings);
    },

    setTeam(room, player, { playerId, team }) {
      if (room.state !== 'lobby') fail('เปลี่ยนทีมได้เฉพาะในล็อบบี้');
      const target = getPlayer(room, playerId && isHost(room, player) ? playerId : player.id);
      if (!target) fail('ไม่พบผู้เล่น');
      target.team = TEAMS.includes(team) ? team : null;
    },

    shuffleTeams(room, player) {
      requireHost(room, player);
      if (room.state !== 'lobby') fail('สุ่มทีมได้เฉพาะในล็อบบี้');
      const ps = [...room.players].sort(() => Math.random() - 0.5);
      ps.forEach((p, i) => (p.team = TEAMS[i % 2]));
    },

    kick(room, player, { playerId }, { presence, now }) {
      requireHost(room, player);
      if (playerId === player.id || !getPlayer(room, playerId)) fail('ไม่พบผู้เล่น');
      removePlayer(room, playerId, presence, now);
    },

    start(room, player, _d, { now }) {
      requireHost(room, player, 'เฉพาะหัวห้องที่เริ่มเกมได้');
      if (room.state !== 'lobby') fail('เกมเริ่มไปแล้ว');
      startRound(room, now);
    },

    // รายงานว่ามีคนพูดคำบนหัวตัวเอง: killer = คนที่ทำให้พูด, killer === victim = ฆ่าตัวตาย
    kill(room, player, { victim, killer }, { now }) {
      if (room.state !== 'playing') fail('ไม่ได้อยู่ระหว่างเล่น');
      const r = room.round;
      if (!r.participants.includes(victim) || !r.participants.includes(killer)) fail('ข้อมูลไม่ถูกต้อง');
      if (!r.alive[victim]) fail('ผู้เล่นคนนี้ตายไปแล้ว');
      const event = { id: makeId(), victim, killer, word: r.words[victim], by: player.id, at: now };
      if (room.settings.mode === 'respawn') {
        const used = new Set(r.used);
        event.newWord = pickWord(poolFor(room.settings.category, room.settings.customWords), used);
        r.used = [...used];
        r.words[victim] = event.newWord;
      } else {
        r.alive[victim] = false;
      }
      r.events.push(event);
      if (shouldEndEarly(room)) endPlaying(room, 'lastone', now);
    },

    // ยกเลิกการตาย (กรณีกดผิด) — หัวห้องหรือคนที่กดรายงานเท่านั้น
    undoKill(room, player, { eventId }) {
      if (room.state !== 'playing') fail('ยกเลิกได้เฉพาะระหว่างเล่น');
      const r = room.round;
      const idx = r.events.findIndex((e) => e.id === eventId);
      if (idx < 0) fail('ไม่พบรายการนี้');
      const e = r.events[idx];
      if (!isHost(room, player) && e.by !== player.id) fail('เฉพาะหัวห้องหรือคนที่กดเท่านั้น', 'forbidden');
      if (room.settings.mode === 'respawn') {
        if (r.events.slice(idx + 1).some((x) => x.victim === e.victim)) fail('ต้องยกเลิกรายการหลังสุดของคนนี้ก่อน');
        r.words[e.victim] = e.word;
      } else {
        r.alive[e.victim] = true;
      }
      r.events.splice(idx, 1);
    },

    endRound(room, player, _d, { now }) {
      requireHost(room, player);
      if (room.state === 'playing') endPlaying(room, 'host', now);
      else if (room.state === 'guessing') finishRound(room);
    },

    addTime(room, player, { seconds }, { now }) {
      requireHost(room, player);
      if (room.state !== 'playing') fail('ไม่ได้อยู่ระหว่างเล่น');
      const add = clampInt(seconds, -600, 600, 60) * 1000;
      room.round.endsAt = Math.max(now + 5000, room.round.endsAt + add);
    },

    // หมดเวลา: ผู้รอดชีวิตกดว่าทายคำตัวเองถูกหรือไม่ (เจ้าตัวหรือหัวห้องกดแทนได้)
    guess(room, player, { playerId, correct }) {
      if (room.state !== 'guessing') fail('ยังไม่ถึงช่วงทายคำ');
      const target = playerId || player.id;
      if (target !== player.id && !isHost(room, player)) fail('กดได้เฉพาะของตัวเอง', 'forbidden');
      if (!room.round.alive[target]) fail('ผู้เล่นคนนี้ไม่ได้รอดจนจบ');
      room.round.guesses[target] = !!correct;
      if (survivorsOf(room).every((id) => room.round.guesses[id] !== undefined)) finishRound(room);
    },

    backToLobby(room, player) {
      requireHost(room, player);
      if (room.state !== 'results') fail('ยังไม่จบรอบ');
      room.state = 'lobby';
    },

    resetScores(room, player) {
      requireHost(room, player);
      if (room.state !== 'lobby') fail('รีเซ็ตได้เฉพาะในล็อบบี้');
      for (const p of room.players) p.total = 0;
    },
  };

  // ---------------------------------------------------------------------------
  // มุมมองของผู้เล่นแต่ละคน (ซ่อนคำบนหัวของตัวเอง และไม่ส่ง token ของคนอื่น)
  // ---------------------------------------------------------------------------
  function viewFor(room, meId, presence = {}, now = Date.now()) {
    const r = room.round;
    const inRound = r && room.state !== 'lobby';
    const live = inRound ? computeScores(room) : null;
    const players = room.players.map((p) => {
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
        connected: p.id === meId || now - (presence[p.id] || 0) < OFFLINE_MS,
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
      serverNow: now,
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

  const META = { modes: MODES, categories: CATEGORY_LIST, defaultPoints: DEFAULT_POINTS };

  // ---------------------------------------------------------------------------
  // HostSession: ห้องหนึ่งห้องที่เก็บในเบราว์เซอร์ของหัวห้อง รับคำขอจากผู้เล่นทุกคน
  // ---------------------------------------------------------------------------
  class HostSession {
    constructor(saved) {
      this.room = saved ? saved.room : null;
      this.hostToken = saved ? saved.hostToken : null;
      this.presence = {};
    }

    static create(body, now = Date.now()) {
      const { room, player } = createRoom(body, now);
      const s = new HostSession();
      s.room = room;
      s.hostToken = player.token;
      s.presence[player.id] = now;
      return s;
    }

    toJSON() {
      return { room: this.room, hostToken: this.hostToken };
    }

    get hostId() {
      return this.room.hostId;
    }

    playerByToken(token) {
      return token ? this.room.players.find((p) => p.token === token) : null;
    }

    touch(playerId, now = Date.now()) {
      if (playerId) this.presence[playerId] = now;
    }

    offline(playerId) {
      delete this.presence[playerId];
    }

    view(playerId, now = Date.now()) {
      this.presence[this.room.hostId] = now; // หัวห้องออนไลน์เสมอเมื่อโค้ดนี้ทำงาน
      return viewFor(this.room, playerId, this.presence, now);
    }

    // รับคำขอ { action, token, ...ข้อมูล } คืน { ok, token?, playerId?, state?, error?, gone? }
    handle(body = {}, now = Date.now()) {
      const room = this.room;
      try {
        tick(room, now);
        if (body.action === 'join') {
          if (body.token && !this.playerByToken(body.token)) return { ok: false, error: 'คุณไม่ได้อยู่ในห้องนี้แล้ว', gone: true };
          const player = this.playerByToken(body.token) || joinRoom(room, body);
          this.touch(player.id, now);
          return { ok: true, code: room.code, token: player.token, playerId: player.id, state: this.view(player.id, now) };
        }
        const me = this.playerByToken(body.token);
        if (!me) return { ok: false, error: 'คุณไม่ได้อยู่ในห้องนี้แล้ว', gone: true };
        this.touch(me.id, now);
        if (body.action !== 'state') {
          const fn = actions[body.action];
          if (!fn) fail('คำสั่งไม่ถูกต้อง');
          fn(room, me, body, { presence: this.presence, now });
          if (body.action === 'leave') return { ok: true, left: true, playerId: me.id };
        }
        return { ok: true, playerId: me.id, state: this.view(me.id, now) };
      } catch (e) {
        if (e instanceof GameError) return { ok: false, error: e.message };
        throw e;
      }
    }
  }

  return {
    META, MODES, DEFAULT_POINTS, GameError, HostSession,
    createRoom, joinRoom, actions, tick, viewFor, computeScores, getPlayer,
  };
});
