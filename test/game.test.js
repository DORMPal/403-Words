const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { io: Client } = require('socket.io-client');
const { server, io, rooms } = require('../server');

let url;
const clients = [];
before(() => new Promise((r) => server.listen(0, () => { url = `http://localhost:${server.address().port}`; r(); })));
after(() => {
  clients.forEach((c) => c.close());
  for (const r of rooms.values()) {
    clearTimeout(r.timer);
    clearTimeout(r.emptyTimer);
    for (const p of r.players.values()) clearTimeout(p.leaveTimer);
  }
  io.close();
});

function connect() {
  const c = Client(url, { forceNew: true, transports: ['websocket'] });
  c.last = null;
  c.on('state', (s) => (c.last = s));
  clients.push(c);
  return new Promise((r) => c.on('connect', () => r(c)));
}
const call = (c, ev, data) => new Promise((r) => c.emit(ev, data, r));
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function setupRoom(n, settings) {
  const host = await connect();
  const res = await call(host, 'create', { name: 'P0', settings });
  assert.ok(res.ok, res.error);
  const cs = [host];
  for (let i = 1; i < n; i++) {
    const c = await connect();
    const j = await call(c, 'join', { code: res.code, name: `P${i}` });
    assert.ok(j.ok, j.error);
    cs.push(c);
  }
  await tick();
  return { cs, code: res.code, ids: cs.map((c) => c.last.me) };
}

test('classic: hidden own word, kill, self-kill, last-one-standing, guessing, scoring', async () => {
  const { cs, ids } = await setupRoom(4, { mode: 'classic', category: 'food', duration: 120 });
  assert.equal((await call(cs[1], 'start')).ok, false, 'non-host cannot start');
  assert.ok((await call(cs[0], 'start')).ok);
  await tick();
  const view = cs[0].last;
  assert.equal(view.state, 'playing');
  assert.equal(view.players.find((p) => p.id === ids[0]).word, null, 'own word hidden');
  assert.ok(view.players.find((p) => p.id === ids[1]).word, 'others visible');

  assert.ok((await call(cs[2], 'kill', { victim: ids[1], killer: ids[0] })).ok); // P0 kills P1
  assert.ok((await call(cs[2], 'kill', { victim: ids[2], killer: ids[2] })).ok); // P2 self-kill
  assert.equal((await call(cs[2], 'kill', { victim: ids[1], killer: ids[0] })).ok, false, 'already dead');
  await tick();
  assert.equal(cs[0].last.state, 'playing');
  assert.ok((await call(cs[1], 'kill', { victim: ids[3], killer: ids[1] })).ok); // dead P1 kills P3 → only P0 left
  await tick();
  assert.equal(cs[0].last.state, 'guessing');
  assert.equal(cs[0].last.round.endedReason, 'lastone');
  assert.equal((await call(cs[1], 'guess', { playerId: ids[0], correct: true })).ok, false, 'others cannot guess for you');
  assert.ok((await call(cs[0], 'guess', { correct: true })).ok);
  await tick();
  const r = cs[0].last;
  assert.equal(r.state, 'results');
  const score = (i) => r.players.find((p) => p.id === ids[i]).roundScore;
  assert.equal(score(0), 1 + 1 + 2); // kill + survive + guess
  assert.equal(score(1), 1); // kill
  assert.equal(score(2), -1); // self kill
  assert.equal(score(3), 0);
  assert.ok(r.players.every((p) => p.word), 'words revealed at results');
  assert.equal(r.players.find((p) => p.id === ids[0]).total, 4);
});

test('timer ends round, undo restores player', async () => {
  const { cs, ids } = await setupRoom(3, { mode: 'classic', category: 'animal', duration: 30 });
  await call(cs[0], 'start');
  await call(cs[1], 'kill', { victim: ids[2], killer: ids[1] });
  await tick();
  const ev = cs[0].last.round.events[0];
  assert.equal((await call(cs[2], 'undoKill', { eventId: ev.id })).ok, false, 'only host/reporter can undo');
  assert.ok((await call(cs[1], 'undoKill', { eventId: ev.id })).ok);
  await tick();
  assert.equal(cs[0].last.players.find((p) => p.id === ids[2]).alive, true);
  cs[0].emit('addTime', { seconds: -600 }); // clamps to ~5s left
  await tick(5600);
  assert.equal(cs[0].last.state, 'guessing');
  assert.equal(cs[0].last.round.endedReason, 'timeup');
});

test('respawn: new word after death, no survive bonus, everyone guesses', async () => {
  const { cs, ids } = await setupRoom(3, { mode: 'respawn', category: 'daily', duration: 60 });
  await call(cs[0], 'start');
  await tick();
  const before = cs[0].last.players.find((p) => p.id === ids[1]).word;
  await call(cs[0], 'kill', { victim: ids[1], killer: ids[0] });
  await tick();
  const p1 = cs[0].last.players.find((p) => p.id === ids[1]);
  assert.equal(p1.alive, true);
  assert.notEqual(p1.word, before);
  assert.equal(cs[1].last.round.events[0].newWord, null, 'victim cannot see own new word');
  cs[0].emit('endRound');
  await tick();
  assert.equal(cs[0].last.state, 'guessing');
  for (const c of cs) await call(c, 'guess', { correct: false });
  await tick();
  const r = cs[0].last;
  assert.equal(r.state, 'results');
  assert.equal(r.players.find((p) => p.id === ids[0]).roundScore, 1);
  assert.equal(r.players.find((p) => p.id === ids[2]).roundScore, 0);
});

test('team: team-kill penalty and early end when one team remains', async () => {
  const { cs, ids } = await setupRoom(4, { mode: 'team', category: 'all', duration: 60 });
  cs[0].emit('setTeam', { playerId: ids[0], team: 'red' });
  cs[0].emit('setTeam', { playerId: ids[1], team: 'red' });
  cs[0].emit('setTeam', { playerId: ids[2], team: 'blue' });
  cs[0].emit('setTeam', { playerId: ids[3], team: 'blue' });
  await tick();
  assert.ok((await call(cs[0], 'start')).ok);
  await call(cs[0], 'kill', { victim: ids[1], killer: ids[0] }); // team kill
  await call(cs[0], 'kill', { victim: ids[2], killer: ids[0] });
  await tick();
  assert.equal(cs[0].last.state, 'playing');
  await call(cs[0], 'kill', { victim: ids[3], killer: ids[0] }); // blue wiped
  await tick();
  assert.equal(cs[0].last.state, 'guessing');
  cs[0].emit('endRound');
  await tick();
  const p0 = cs[0].last.players.find((p) => p.id === ids[0]);
  assert.equal(p0.stats.teamKills, 1);
  assert.equal(p0.roundScore, -1 + 1 + 1 + 1); // teamkill, 2 kills, survive
});

test('reconnect with playerId, join errors', async () => {
  const { cs, code, ids } = await setupRoom(2, { mode: 'classic', category: 'custom', customWords: 'ก,ข,ค', duration: 60 });
  const bad = await connect();
  assert.equal((await call(bad, 'join', { code: 'ZZZZZ', name: 'x' })).ok, false);
  assert.equal((await call(bad, 'join', { code, name: 'P1' })).ok, false, 'duplicate name');
  await call(cs[0], 'start');
  assert.equal((await call(bad, 'join', { code, name: 'late' })).ok, false, 'in progress');
  cs[1].close();
  const again = await connect();
  const r = await call(again, 'join', { code, playerId: ids[1] });
  assert.ok(r.ok);
  await tick();
  assert.equal(again.last.state, 'playing');
  assert.equal(again.last.me, ids[1]);
  assert.ok(['ก', 'ข', 'ค'].includes(again.last.players.find((p) => p.id === ids[0]).word));
});
