const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { HostSession } = require('../public/game.js');

let clock = Date.now();
let session = null;

// ผู้เล่นจำลอง: ส่งคำขอเข้า HostSession เหมือนส่งผ่าน WebRTC
function client(token) {
  const c = {
    token, last: null,
    async act(action, data = {}) {
      const r = session.handle({ action, token: c.token, ...data }, clock);
      if (r.state) c.last = r.state;
      return r;
    },
    poll: () => c.act('state'),
  };
  return c;
}
const call = async (body) => session.handle(body, clock);

async function setupRoom(n, settings) {
  session = HostSession.create({ name: 'P0', settings }, clock);
  const cs = [client(session.hostToken)];
  for (let i = 1; i < n; i++) {
    const j = await call({ action: 'join', name: `P${i}` });
    assert.ok(j.ok, j.error);
    cs.push(client(j.token));
  }
  for (const c of cs) await c.poll();
  return { cs, code: session.room.code, ids: cs.map((c) => c.last.me) };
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

test('rejoin with token, join errors, kick, offline status, host cannot leave', async () => {
  const { cs, ids } = await setupRoom(3, { mode: 'classic', category: 'custom', customWords: 'ก,ข,ค', duration: 60 });
  assert.throws(() => HostSession.create({ name: 'x', settings: { category: 'custom', customWords: '' } }));
  assert.equal((await call({ action: 'join', name: 'P1' })).ok, false, 'duplicate name');
  assert.equal((await call({ action: 'state', token: 'nope' })).gone, true);
  assert.equal((await call({ action: 'join', token: 'nope' })).gone, true, 'stale token is gone');
  assert.ok((await cs[0].act('kick', { playerId: ids[2] })).ok);
  assert.equal((await cs[2].poll()).gone, true, 'kicked player is gone');
  assert.equal((await cs[0].act('leave')).ok, false, 'host must close room instead');
  await cs[0].act('start');
  assert.equal((await call({ action: 'join', name: 'late' })).ok, false, 'in progress');
  const again = await call({ action: 'join', token: cs[1].token });
  assert.ok(again.ok);
  assert.equal(again.state.me, ids[1]);
  assert.ok(['ก', 'ข', 'ค'].includes(again.state.players.find((p) => p.id === ids[0]).word));
  session.offline(ids[1]);
  assert.equal(session.view(ids[0], clock).players.find((p) => p.id === ids[1]).connected, false);
  // บันทึก/โหลดห้องคืน (หัวห้องรีเฟรชหน้า)
  const restored = new HostSession(JSON.parse(JSON.stringify(session.toJSON())));
  assert.equal(restored.view(ids[0], clock).state, 'playing');
  assert.equal(restored.hostToken, cs[0].token);
});
