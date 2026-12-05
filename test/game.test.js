const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { handle } = require('../lib/handler');
const { redisStore } = require('../lib/store');

let clock = Date.now();
const call = async (body, now = clock) => (await handle(body, now)).body;

// ผู้เล่นจำลอง: เก็บ token ไว้ส่งทุกคำขอ
function client(code, token) {
  const c = {
    code, token, last: null,
    async act(action, data = {}) {
      const r = await call({ action, code: c.code, token: c.token, ...data });
      if (r.state) c.last = r.state;
      return r;
    },
    poll: () => c.act('state'),
  };
  return c;
}

async function setupRoom(n, settings) {
  const res = await call({ action: 'create', name: 'P0', settings });
  assert.ok(res.ok, res.error);
  const cs = [client(res.code, res.token)];
  for (let i = 1; i < n; i++) {
    const j = await call({ action: 'join', code: res.code.toLowerCase(), name: `P${i}` });
    assert.ok(j.ok, j.error);
    cs.push(client(res.code, j.token));
  }
  for (const c of cs) await c.poll();
  return { cs, code: res.code, ids: cs.map((c) => c.last.me) };
}
const P = (c, id) => c.last.players.find((p) => p.id === id);

test('classic: hidden own word, kill, self-kill, last-one-standing, guessing, scoring', async () => {
  const { cs, ids } = await setupRoom(4, { mode: 'classic', category: 'food', duration: 120 });
  assert.equal((await cs[1].act('start')).ok, false, 'non-host cannot start');
  assert.ok((await cs[0].act('start')).ok);
  assert.equal(cs[0].last.state, 'playing');
  assert.equal(P(cs[0], ids[0]).word, null, 'own word hidden');
  assert.ok(P(cs[0], ids[1]).word, 'others visible');
  assert.ok(!JSON.stringify(cs[0].last).includes(cs[1].token), 'tokens never leaked');

  assert.ok((await cs[2].act('kill', { victim: ids[1], killer: ids[0] })).ok);
  assert.ok((await cs[2].act('kill', { victim: ids[2], killer: ids[2] })).ok);
  assert.equal((await cs[2].act('kill', { victim: ids[1], killer: ids[0] })).ok, false, 'already dead');
  assert.equal(cs[2].last.state, 'playing');
  assert.ok((await cs[1].act('kill', { victim: ids[3], killer: ids[1] })).ok);
  assert.equal(cs[1].last.state, 'guessing');
  assert.equal(cs[1].last.round.endedReason, 'lastone');
  assert.equal((await cs[1].act('guess', { playerId: ids[0], correct: true })).ok, false, 'others cannot guess for you');
  assert.ok((await cs[0].act('guess', { correct: true })).ok);
  const r = cs[0].last;
  assert.equal(r.state, 'results');
  const score = (i) => P(cs[0], ids[i]).roundScore;
  assert.equal(score(0), 1 + 1 + 2);
  assert.equal(score(1), 1);
  assert.equal(score(2), -1);
  assert.equal(score(3), 0);
  assert.ok(r.players.every((p) => p.word), 'words revealed at results');
  assert.equal(P(cs[0], ids[0]).total, 4);
  assert.ok((await cs[0].act('backToLobby')).ok);
  assert.equal(cs[0].last.state, 'lobby');
});

test('timer ends round lazily on poll, undo restores player', async () => {
  const { cs, ids } = await setupRoom(3, { mode: 'classic', category: 'animal', duration: 30 });
  await cs[0].act('start');
  await cs[1].act('kill', { victim: ids[2], killer: ids[1] });
  const ev = cs[1].last.round.events[0];
  assert.equal((await cs[2].act('undoKill', { eventId: ev.id })).ok, false, 'only host/reporter can undo');
  assert.ok((await cs[1].act('undoKill', { eventId: ev.id })).ok);
  assert.equal(P(cs[1], ids[2]).alive, true);
  const saved = clock;
  clock += 31_000;
  await cs[2].poll();
  clock = saved;
  assert.equal(cs[2].last.state, 'guessing');
  assert.equal(cs[2].last.round.endedReason, 'timeup');
});

test('respawn: new word after death, no survive bonus, everyone guesses', async () => {
  const { cs, ids } = await setupRoom(3, { mode: 'respawn', category: 'daily', duration: 60 });
  await cs[0].act('start');
  const before = P(cs[0], ids[1]).word;
  await cs[0].act('kill', { victim: ids[1], killer: ids[0] });
  const p1 = P(cs[0], ids[1]);
  assert.equal(p1.alive, true);
  assert.notEqual(p1.word, before);
  await cs[1].poll();
  assert.equal(cs[1].last.round.events[0].newWord, null, 'victim cannot see own new word');
  await cs[0].act('endRound');
  assert.equal(cs[0].last.state, 'guessing');
  for (const c of cs) await c.act('guess', { correct: false });
  await cs[0].poll();
  assert.equal(cs[0].last.state, 'results');
  assert.equal(P(cs[0], ids[0]).roundScore, 1);
  assert.equal(P(cs[0], ids[2]).roundScore, 0);
});

test('team: team-kill penalty and early end when one team remains', async () => {
  const { cs, ids } = await setupRoom(4, { mode: 'team', category: 'all', duration: 60 });
  for (const [i, t] of [[0, 'red'], [1, 'red'], [2, 'blue'], [3, 'blue']]) await cs[0].act('setTeam', { playerId: ids[i], team: t });
  assert.ok((await cs[0].act('start')).ok);
  await cs[0].act('kill', { victim: ids[1], killer: ids[0] });
  await cs[0].act('kill', { victim: ids[2], killer: ids[0] });
  assert.equal(cs[0].last.state, 'playing');
  await cs[0].act('kill', { victim: ids[3], killer: ids[0] });
  assert.equal(cs[0].last.state, 'guessing');
  await cs[0].act('endRound');
  const p0 = P(cs[0], ids[0]);
  assert.equal(p0.stats.teamKills, 1);
  assert.equal(p0.roundScore, -1 + 1 + 1 + 1);
});

test('rejoin with token, join errors, kick, host hand-off', async () => {
  const { cs, code, ids } = await setupRoom(3, { mode: 'classic', category: 'custom', customWords: 'ก,ข,ค', duration: 60 });
  assert.equal((await call({ action: 'join', code: 'ZZZZZ', name: 'x' })).ok, false);
  assert.equal((await call({ action: 'join', code, name: 'P1' })).ok, false, 'duplicate name');
  assert.equal((await call({ action: 'state', code, token: 'nope' })).gone, true);
  assert.ok((await cs[0].act('kick', { playerId: ids[2] })).ok);
  assert.equal((await cs[2].poll()).gone, true, 'kicked player is gone');
  await cs[0].act('start');
  assert.equal((await call({ action: 'join', code, name: 'late' })).ok, false, 'in progress');
  const again = await call({ action: 'join', code, token: cs[1].token });
  assert.ok(again.ok);
  assert.equal(again.state.me, ids[1]);
  assert.ok(['ก', 'ข', 'ค'].includes(again.state.players.find((p) => p.id === ids[0]).word));
  // หัวห้องหายไปนาน → P1 ได้เป็นหัวห้องแทน
  const saved = clock;
  clock += 26_000;
  await cs[1].poll();
  clock = saved;
  assert.equal(cs[1].last.hostId, ids[1]);
  assert.equal(P(cs[1], ids[0]).connected, false);
});

// ---------------------------------------------------------------------------
// ทดสอบ adapter ของ Upstash Redis กับเซิร์ฟเวอร์ REST จำลอง
// ---------------------------------------------------------------------------
function fakeUpstash() {
  const kv = new Map();
  const hashes = new Map();
  const exec = ([c, ...a]) => {
    switch (c.toUpperCase()) {
      case 'SET': {
        const [k, v, ...opts] = a;
        if (opts.map((o) => String(o).toUpperCase()).includes('NX') && kv.has(k)) return null;
        kv.set(k, v);
        return 'OK';
      }
      case 'GET': return kv.has(a[0]) ? kv.get(a[0]) : null;
      case 'DEL': return Number(kv.delete(a[0]) || hashes.delete(a[0]));
      case 'HSET': { const h = hashes.get(a[0]) || {}; h[a[1]] = a[2]; hashes.set(a[0], h); return 1; }
      case 'HGETALL': return Object.entries(hashes.get(a[0]) || {}).flat();
      case 'EXPIRE': return 1;
      case 'EVAL': return kv.get(a[2]) === a[3] ? Number(kv.delete(a[2])) : 0;
      default: return { error: `unknown ${c}` };
    }
  };
  const srv = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => (data += d));
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer t0k') return res.end(JSON.stringify({ error: 'unauthorized' }));
      const body = JSON.parse(data);
      // หน่วงเวลาเล็กน้อยเพื่อให้คำขอพร้อมกันแทรกกันได้จริง
      setTimeout(() => {
        const one = (cmd) => { const r = exec(cmd); return r && r.error ? r : { result: r }; };
        res.end(JSON.stringify(req.url.endsWith('/pipeline') ? body.map(one) : one(body)));
      }, Math.random() * 5);
    });
  });
  return new Promise((r) => srv.listen(0, () => r({ srv, url: `http://localhost:${srv.address().port}` })));
}

test('redis store: lock prevents lost updates under concurrency', async () => {
  const { srv, url } = await fakeUpstash();
  try {
    const store = redisStore(url, 't0k');
    const room = { code: 'ABCDE', players: [{ id: 'a' }], n: 0 };
    assert.equal(await store.createRoom(room), true);
    assert.equal(await store.createRoom(room), false, 'NX prevents overwrite');
    await Promise.all(Array.from({ length: 25 }, () => store.update('ABCDE', (r) => { r.n++; })));
    const { room: after, presence } = await store.read('ABCDE', 'a', 123);
    assert.equal(after.n, 25);
    assert.deepEqual(presence, { a: 123 });
    const missing = await store.read('NOPE1', null, 1);
    assert.equal(missing.room, null);
  } finally {
    srv.close();
  }
});
