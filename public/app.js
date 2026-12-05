/* 403 Words — client (HTTP API + polling ใช้ได้บน Vercel) */
const $app = document.getElementById('app');
const $modal = document.getElementById('modal');
const $toast = document.getElementById('toast');

let meta = { modes: [], categories: [], defaultPoints: {} };
let S = null; // สถานะล่าสุดจากเซิร์ฟเวอร์
let clockOffset = 0;
let screen = 'home'; // home | create  (เมื่ออยู่ในห้องจะใช้ S.state)
let draft = null; // ค่าตั้งค่าที่กำลังแก้ไข
let timeupNotified = 0;

const POINT_LABELS = {
  kill: 'ฆ่าคนอื่น',
  selfKill: 'ฆ่าตัวเอง / ฆ่าเพื่อนร่วมทีม',
  killed: 'ถูกฆ่า',
  survive: 'รอดจนจบ',
  guessRight: 'ทายคำตัวเองถูก',
  guessWrong: 'ทายคำตัวเองผิด',
};
const TIME_PRESETS = [3, 5, 10, 15, 20];

// ---------------------------------------------------------------- helpers
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content; };
const store = {
  get name() { return localStorage.getItem('fw_name') || ''; },
  set name(v) { localStorage.setItem('fw_name', v); },
  get session() { try { return JSON.parse(localStorage.getItem('fw_session')); } catch { return null; } },
  set session(v) { v ? localStorage.setItem('fw_session', JSON.stringify(v)) : localStorage.removeItem('fw_session'); },
};
function toast(msg, ms = 2400) {
  $toast.textContent = msg;
  $toast.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $toast.classList.add('hidden'), ms);
}
// ส่งคำสั่งไปหัวห้อง (หรือจัดการเองถ้าเราเป็นหัวห้อง) แล้วอัปเดตหน้าจอ
async function emit(action, data = {}) {
  let r;
  if (action === 'create') r = await Net.createRoom(data);
  else if (action === 'join') r = await Net.joinRoom(data.code, { name: data.name });
  else r = await Net.request(action, data);
  if (r.ok && r.token) store.session = { code: r.code, token: r.token, host: !!r.host };
  if (r.state) applyState(r.state);
  if (!r.ok) (r.gone && S ? leftRoom(r.error) : toast(r.error || 'เกิดข้อผิดพลาด'));
  return r;
}
const fmtPts = (n) => (n > 0 ? `+${n}` : `${n}`);
const fmtTime = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const player = (id) => S.players.find((p) => p.id === id);
const pname = (id) => esc(player(id)?.name || '?');
const me = () => player(S.me);
const isHost = () => S && S.hostId === S.me;
const modeOf = (id) => meta.modes.find((m) => m.id === id) || { name: id };
const catOf = (id) => meta.categories.find((c) => c.id === id) || { name: id };
const teamName = (t) => (t === 'red' ? 'ทีมแดง' : t === 'blue' ? 'ทีมฟ้า' : 'ยังไม่เลือกทีม');

function openModal(html, bind) {
  $modal.innerHTML = '';
  $modal.appendChild(h(`<div class="modal-box">${html}</div>`));
  $modal.classList.remove('hidden');
  $modal.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
  bind && bind($modal);
}
function closeModal() { $modal.classList.add('hidden'); $modal.innerHTML = ''; }
$modal.addEventListener('click', (e) => { if (e.target === $modal) closeModal(); });

function beep() {
  try {
    navigator.vibrate && navigator.vibrate([200, 100, 200]);
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.25, 0.5].forEach((t) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.2, ctx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.2);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.2);
    });
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- sync
let lastJson = '';

let lastServerNow = 0;
function applyState(st) {
  if (S && st.code === S.code && st.serverNow < lastServerNow) return; // ข้อความเก่าที่มาถึงช้า
  lastServerNow = st.serverNow;
  clockOffset = st.serverNow - Date.now();
  const json = JSON.stringify({ ...st, serverNow: 0 });
  if (json === lastJson && S) return; // ไม่มีอะไรเปลี่ยน ไม่ต้องวาดใหม่
  lastJson = json;
  const prev = S;
  S = st;
  if (prev && prev.state === 'playing' && st.state === 'guessing' && timeupNotified !== st.round.number) {
    timeupNotified = st.round.number;
    beep();
    toast(st.round.endedReason === 'timeup' ? 'หมดเวลา!' : 'จบรอบ!');
  }
  if (prev?.state !== st.state) closeModal();
  if (new URLSearchParams(location.search).get('room') !== st.code) history.replaceState(null, '', `/?room=${st.code}`);
  render();
}

function leftRoom(msg) {
  store.session = null; S = null; lastJson = ''; lastServerNow = 0; screen = 'home';
  history.replaceState(null, '', '/');
  closeModal();
  if (msg) toast(msg, 3500);
  render();
}

Net.onState = applyState;
Net.onGone = (msg) => leftRoom(msg);
Net.onStatus = (msg) => toast(msg, 3000);

// หัวห้องปิดแท็บ = ปิดห้อง จึงเตือนก่อน
window.addEventListener('beforeunload', (e) => {
  if (Net.isHost() && Net.peerCount() > 0) { e.preventDefault(); e.returnValue = ''; }
});

async function init() {
  meta = Game.META;
  render();
  // กลับเข้าห้องเดิมอัตโนมัติ (รีเฟรชหน้า / เปิดแอปใหม่)
  const sess = store.session;
  const urlCode = new URLSearchParams(location.search).get('room');
  if (sess && (!urlCode || urlCode.toUpperCase() === sess.code)) {
    toast('กำลังกลับเข้าห้องเดิม…', 4000);
    const r = await Net.resume(sess);
    if (r.state) applyState(r.state);
    if (!r.ok) { store.session = null; toast(r.error || 'กลับเข้าห้องเดิมไม่ได้', 3500); }
  }
}

// ---------------------------------------------------------------- render
function render() {
  const view = S ? S.state : screen;
  document.body.dataset.view = view;
  const renderers = { home: renderHome, create: renderCreate, lobby: renderLobby, playing: renderPlaying, guessing: renderGuessing, results: renderResults };
  (renderers[view] || renderHome)();
}

function renderHome() {
  const urlCode = new URLSearchParams(location.search).get('room') || '';
  $app.innerHTML = '';
  $app.appendChild(h(`
    <section class="panel stack">
      <h1>เกมคำต้องห้าม</h1>
      <p class="muted">ทุกคนจะมีคำต้องห้ามติดอยู่บนหัว มองเห็นคำของเพื่อนแต่ไม่เห็นคำของตัวเอง
      ชวนคุยให้เพื่อนเผลอพูดคำบนหัวตัวเองออกมา แต่ระวังอย่าพูดคำของตัวเองเสียเอง!</p>
      <div>
        <label for="name">ชื่อของคุณ</label>
        <input id="name" maxlength="20" placeholder="เช่น ต้นข้าว" value="${esc(store.name)}" autocomplete="nickname" />
      </div>
    </section>
    <section class="panel stack">
      <h2>เข้าร่วมห้อง</h2>
      <input id="code" class="code" maxlength="5" placeholder="รหัสห้อง" value="${esc(urlCode)}" autocomplete="off" />
      <button class="big" id="joinBtn">เข้าห้อง</button>
    </section>
    <section class="panel stack">
      <h2>สร้างห้องใหม่</h2>
      <p class="muted">เลือกโหมด หมวดคำ และตั้งเวลาได้</p>
      <button class="big secondary" id="createBtn">สร้างห้อง</button>
    </section>
  `));
  const nameEl = document.getElementById('name');
  const getName = () => {
    const n = nameEl.value.trim();
    if (!n) { toast('กรุณาใส่ชื่อก่อน'); nameEl.focus(); return null; }
    store.name = n;
    return n;
  };
  document.getElementById('joinBtn').onclick = async () => {
    const name = getName(); if (!name) return;
    const code = document.getElementById('code').value.trim().toUpperCase();
    if (code.length < 5) return toast('กรุณาใส่รหัสห้อง 5 ตัว');
    const btn = document.getElementById('joinBtn');
    btn.disabled = true; btn.textContent = 'กำลังเชื่อมต่อ…';
    const r = await emit('join', { code, name });
    if (!r.ok && btn.isConnected) { btn.disabled = false; btn.textContent = 'เข้าห้อง'; }
  };
  document.getElementById('code').addEventListener('keydown', (e) => e.key === 'Enter' && document.getElementById('joinBtn').click());
  document.getElementById('createBtn').onclick = () => {
    if (!getName()) return;
    draft = defaultDraft();
    screen = 'create';
    render();
  };
}

function defaultDraft() {
  return { mode: 'classic', category: 'daily', duration: 300, customWords: [], points: { ...meta.defaultPoints } };
}

// ฟอร์มตั้งค่าห้อง ใช้ทั้งตอนสร้างห้องและในล็อบบี้ (หัวห้อง)
function settingsForm(d, onChange) {
  const mins = d.duration / 60;
  const frag = h(`
    <div class="stack settings">
      <div>
        <label>โหมดเกม</label>
        <div class="options">
          ${meta.modes.map((m) => `<button type="button" class="option ${d.mode === m.id ? 'active' : ''}" data-mode="${m.id}"><strong>${esc(m.name)}</strong><small>${esc(m.desc)}</small></button>`).join('')}
        </div>
      </div>
      <div>
        <label>หมวดคำ</label>
        <div class="options">
          ${meta.categories.map((c) => `<button type="button" class="option ${d.category === c.id ? 'active' : ''}" data-cat="${c.id}"><strong>${esc(c.name)}</strong></button>`).join('')}
        </div>
      </div>
      <div class="${d.category === 'custom' ? '' : 'hidden'}">
        <label for="customWords">คำที่ต้องการ (บรรทัดละคำ หรือคั่นด้วย ,)</label>
        <textarea id="customWords" placeholder="แมว&#10;ชานม&#10;ทะเล">${esc(d.customWords.join('\n'))}</textarea>
      </div>
      <div>
        <label>เวลาต่อรอบ (นาที)</label>
        <div class="timepick">
          ${TIME_PRESETS.map((m) => `<button type="button" class="option ${mins === m ? 'active' : ''}" data-min="${m}">${m}</button>`).join('')}
          <input type="number" id="customMin" min="0.5" max="60" step="0.5" value="${mins}" aria-label="กำหนดเวลาเอง (นาที)" />
        </div>
      </div>
      <details>
        <summary>ปรับคะแนน</summary>
        <div class="points mt">
          ${Object.keys(POINT_LABELS).map((k) => `<div><label for="pt-${k}">${POINT_LABELS[k]}</label><input type="number" id="pt-${k}" data-pt="${k}" min="-10" max="10" value="${d.points[k] ?? 0}" /></div>`).join('')}
        </div>
      </details>
    </div>
  `);
  const root = frag.firstElementChild;
  const changed = () => onChange({ ...d });
  root.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => { d.mode = b.dataset.mode; changed(); }));
  root.querySelectorAll('[data-cat]').forEach((b) => (b.onclick = () => { d.category = b.dataset.cat; changed(); }));
  root.querySelectorAll('[data-min]').forEach((b) => (b.onclick = () => { d.duration = Number(b.dataset.min) * 60; changed(); }));
  root.querySelector('#customMin').onchange = (e) => {
    const v = Math.min(60, Math.max(0.5, Number(e.target.value) || 5));
    d.duration = Math.round(v * 60); changed();
  };
  root.querySelector('#customWords').onchange = (e) => {
    d.customWords = e.target.value.split(/[\n,]/).map((w) => w.trim()).filter(Boolean); changed();
  };
  root.querySelectorAll('[data-pt]').forEach((i) => (i.onchange = () => {
    d.points = { ...d.points, [i.dataset.pt]: Number(i.value) || 0 }; changed();
  }));
  return frag;
}

function renderCreate() {
  $app.innerHTML = '';
  $app.appendChild(h(`
    <section class="panel stack">
      <div class="spread"><h2>สร้างห้อง</h2><button class="ghost small" id="back">ย้อนกลับ</button></div>
      <div id="form"></div>
      <button class="big" id="go">สร้างห้อง</button>
    </section>
  `));
  const mount = () => {
    const f = document.getElementById('form');
    const open = f.querySelector('details')?.open;
    f.innerHTML = '';
    f.appendChild(settingsForm(draft, (d) => { draft = d; mount(); }));
    if (open) f.querySelector('details').open = true;
  };
  mount();
  document.getElementById('back').onclick = () => { screen = 'home'; render(); };
  document.getElementById('go').onclick = async () => {
    const ta = document.getElementById('customWords');
    if (ta) draft.customWords = ta.value.split(/[\n,]/).map((w) => w.trim()).filter(Boolean);
    const btn = document.getElementById('go');
    btn.disabled = true; btn.textContent = 'กำลังเปิดห้อง…';
    const r = await emit('create', { name: store.name, settings: draft });
    if (!r.ok && btn.isConnected) { btn.disabled = false; btn.textContent = 'สร้างห้อง'; }
  };
}

function settingsSummary(s) {
  return `
    <div class="row">
      <span class="chip">โหมด: ${esc(modeOf(s.mode).name)}</span>
      <span class="chip">หมวด: ${esc(catOf(s.category).name)}${s.category === 'custom' ? ` (${s.customWords.length} คำ)` : ''}</span>
      <span class="chip">เวลา: ${fmtTime(s.duration * 1000)} นาที</span>
    </div>`;
}

function renderLobby() {
  const host = isHost();
  const team = S.settings.mode === 'team';
  const link = `${location.origin}/?room=${S.code}`;
  const settingsJson = JSON.stringify(S.settings);
  const existing = document.getElementById('lobbySettings');
  const editing = existing && existing.contains(document.activeElement) && document.activeElement.tagName !== 'BUTTON';

  const playersHtml = S.players.map((p) => `
    <li>
      <span><span class="dot ${p.connected ? '' : 'off'}"></span>${esc(p.name)}
        ${p.id === S.hostId ? '<span class="chip host">หัวห้อง</span>' : ''}
        ${p.id === S.me ? '<span class="chip">คุณ</span>' : ''}
        ${team ? `<span class="chip ${p.team || ''}">${teamName(p.team)}</span>` : ''}
      </span>
      <span class="row">
        <span class="muted">${p.total} แต้ม</span>
        ${team && (host || p.id === S.me) ? `<button class="small secondary" data-team="${p.id}">สลับทีม</button>` : ''}
        ${host && p.id !== S.me ? `<button class="small ghost" data-kick="${p.id}">เชิญออก</button>` : ''}
      </span>
    </li>`).join('');

  if (document.body.dataset.rendered === 'lobby' && editing) {
    // ระหว่างหัวห้องพิมพ์ ไม่วาดฟอร์มใหม่ทับ อัปเดตเฉพาะรายชื่อ
    document.getElementById('plist').innerHTML = playersHtml;
    bindLobbyPlayers();
    return;
  }
  const detailsOpen = existing?.querySelector('details')?.open;
  document.body.dataset.rendered = 'lobby';
  $app.innerHTML = '';
  $app.appendChild(h(`
    <section class="panel stack center">
      <h3>รหัสห้อง</h3>
      <div class="room-code">${S.code}</div>
      <div class="row" style="justify-content:center">
        <button class="small secondary" id="copyCode">คัดลอกรหัส</button>
        <button class="small secondary" id="copyLink">คัดลอกลิงก์ชวนเพื่อน</button>
      </div>
      ${host ? '<p class="muted mt">คุณคือหัวห้อง เกมทำงานอยู่บนเครื่องคุณ เปิดหน้านี้ค้างไว้ตลอดเกม (ถ้าเผลอรีเฟรช ห้องจะกลับมาเอง)</p>' : ''}
    </section>
    <section class="panel">
      <div class="spread"><h2>ผู้เล่น (${S.players.length})</h2>
        ${host && team ? '<button class="small secondary" id="shuffle">สุ่มแบ่งทีม</button>' : ''}
      </div>
      <ul class="plist" id="plist">${playersHtml}</ul>
    </section>
    <section class="panel stack" id="lobbySettings">
      <h2>ตั้งค่าห้อง</h2>
      ${host ? '<div id="form"></div>' : settingsSummary(S.settings) + '<p class="muted">รอหัวห้องเริ่มเกม…</p>'}
    </section>
    <div class="stack">
      ${host ? `<button class="big" id="start" ${S.players.length < 2 ? 'disabled' : ''}>เริ่มเกม</button>
        ${S.players.length < 2 ? '<p class="muted center">ต้องมีผู้เล่นอย่างน้อย 2 คน (แนะนำ 3 คนขึ้นไป)</p>' : ''}` : ''}
      <div class="row" style="justify-content:center">
        ${host && S.players.some((p) => p.total) ? '<button class="ghost small" id="reset">รีเซ็ตคะแนนรวม</button>' : ''}
        <button class="ghost small" id="leave">${isHost() ? 'ปิดห้อง' : 'ออกจากห้อง'}</button>
      </div>
    </div>
  `));
  if (host) {
    const d = JSON.parse(settingsJson);
    const form = document.getElementById('form');
    form.appendChild(settingsForm(d, (nd) => emit('updateSettings', { settings: nd })));
    if (detailsOpen) form.querySelector('details').open = true;
  }
  bindLobbyPlayers();
  const copy = async (text, msg) => {
    try { await navigator.clipboard.writeText(text); toast(msg); } catch { prompt('คัดลอก', text); }
  };
  document.getElementById('copyCode').onclick = () => copy(S.code, 'คัดลอกรหัสแล้ว');
  document.getElementById('copyLink').onclick = () => {
    if (navigator.share) navigator.share({ title: 'มาเล่นคำต้องห้ามกัน', text: `รหัสห้อง ${S.code}`, url: link }).catch(() => {});
    else copy(link, 'คัดลอกลิงก์แล้ว');
  };
  document.getElementById('shuffle') && (document.getElementById('shuffle').onclick = () => emit('shuffleTeams'));
  document.getElementById('start') && (document.getElementById('start').onclick = () => emit('start'));
  document.getElementById('reset') && (document.getElementById('reset').onclick = () => confirm('รีเซ็ตคะแนนรวมของทุกคน?') && emit('resetScores'));
  document.getElementById('leave').onclick = leaveRoom;
}

function bindLobbyPlayers() {
  document.querySelectorAll('[data-team]').forEach((b) => (b.onclick = () => {
    const p = player(b.dataset.team);
    emit('setTeam', { playerId: p.id, team: p.team === 'red' ? 'blue' : 'red' });
  }));
  document.querySelectorAll('[data-kick]').forEach((b) => (b.onclick = () => {
    if (confirm(`เชิญ ${player(b.dataset.kick).name} ออกจากห้อง?`)) emit('kick', { playerId: b.dataset.kick });
  }));
}

function leaveRoom() {
  if (!confirm(Net.isHost() ? 'ปิดห้องนี้? ผู้เล่นทุกคนจะออกจากเกม' : 'ออกจากห้องนี้?')) return;
  Net.leave();
  leftRoom();
}

// ---------------------------------------------------------------- playing
function playerCard(p, { actions = '' } = {}) {
  const isMe = p.id === S.me;
  const dead = p.alive === false;
  const hidden = p.word == null;
  const st = p.stats || {};
  const respawn = S.settings.mode === 'respawn';
  return `
    <div class="card ${isMe ? 'me' : ''} ${dead ? 'dead' : ''} ${p.team ? 'team-' + p.team : ''}">
      <div class="spread">
        <span class="name"><span class="dot ${p.connected ? '' : 'off'}"></span>${esc(p.name)}${isMe ? ' (คุณ)' : ''}</span>
        ${dead ? '<span class="chip">ตายแล้ว</span>' : ''}
      </div>
      <div class="word ${hidden ? 'hidden-word' : ''}">${hidden ? '???' : esc(p.word)}</div>
      <div class="stat">ฆ่า ${st.kills || 0}${respawn ? ` · ตาย ${st.deaths || 0}` : ''}${st.selfKills ? ` · ฆ่าตัวเอง ${st.selfKills}` : ''}</div>
      ${actions}
    </div>`;
}

function eventText(e) {
  const self = e.killer === e.victim;
  const word = e.word ? ` คำว่า <b class="w">"${esc(e.word)}"</b>` : '';
  return self
    ? `💀 <b>${pname(e.victim)}</b> เผลอพูด${word} เอง`
    : `🔪 <b>${pname(e.killer)}</b> ฆ่า <b>${pname(e.victim)}</b> ด้วย${word}`;
}

function renderPlaying() {
  document.body.dataset.rendered = 'playing';
  const host = isHost();
  const ps = S.players.filter((p) => p.playing);
  const mine = me();
  const others = ps.filter((p) => p.id !== S.me);
  const killBtn = (p) => (p.alive ? `<button class="small bad" data-kill="${p.id}">${p.id === S.me ? 'ฉันพูดคำตัวเองแล้ว' : 'พูดคำตัวเองแล้ว!'}</button>` : '');
  const ev = [...S.round.events].reverse();
  $app.innerHTML = '';
  $app.appendChild(h(`
    <section class="panel center">
      <div class="muted">รอบที่ ${S.round.number} · ${esc(modeOf(S.settings.mode).name)}</div>
      <div class="timer" id="timer">--:--</div>
      ${host ? `<div class="hostbar mt">
        <button class="small secondary" data-add="-60">-1 นาที</button>
        <button class="small secondary" data-add="60">+1 นาที</button>
        <button class="small ghost" id="endNow">จบรอบเลย</button>
      </div>` : ''}
    </section>
    ${mine && mine.playing ? `<section class="cards" style="margin-bottom:16px">${playerCard(mine, { actions: killBtn(mine) })}</section>` : ''}
    <h2>คำบนหัวของเพื่อน</h2>
    <section class="cards">${others.map((p) => playerCard(p, { actions: killBtn(p) })).join('')}</section>
    <section class="panel mt">
      <h2>เหตุการณ์</h2>
      ${ev.length ? `<ul class="log">${ev.map((e) => `<li><span>${eventText(e)}</span>${host || e.by === S.me ? `<button class="small ghost" data-undo="${e.id}">ยกเลิก</button>` : ''}</li>`).join('')}</ul>` : '<p class="muted">ยังไม่มีใครตาย… ชวนคุยเข้าไว้!</p>'}
    </section>
  `));
  $app.querySelectorAll('[data-kill]').forEach((b) => (b.onclick = () => openKillDialog(b.dataset.kill)));
  $app.querySelectorAll('[data-undo]').forEach((b) => (b.onclick = () => emit('undoKill', { eventId: b.dataset.undo })));
  $app.querySelectorAll('[data-add]').forEach((b) => (b.onclick = () => emit('addTime', { seconds: Number(b.dataset.add) })));
  const endNow = document.getElementById('endNow');
  if (endNow) endNow.onclick = () => confirm('จบรอบนี้ทันที?') && emit('endRound');
  tickTimer();
}

function openKillDialog(victimId) {
  const v = player(victimId);
  const isMe = victimId === S.me;
  const killers = S.players.filter((p) => p.playing && p.id !== victimId);
  openModal(`
    <h2>${isMe ? 'คุณ' : esc(v.name)} พูดคำบนหัวตัวเอง</h2>
    <p class="muted">ใครเป็นคนทำให้${isMe ? 'คุณ' : 'เขา'}พูด?</p>
    <div class="pick">
      ${killers.map((k) => `<button data-killer="${k.id}">${esc(k.name)}${k.id === S.me ? ' (ฉัน)' : ''}${k.alive === false ? ' 💀' : ''}</button>`).join('')}
      <button class="self" data-killer="${victimId}">พูดออกมาเอง (ฆ่าตัวตาย)</button>
    </div>
    <button class="secondary big" data-close>ยกเลิก</button>
  `, (m) => {
    m.querySelectorAll('[data-killer]').forEach((b) => (b.onclick = async () => {
      closeModal();
      const r = await emit('kill', { victim: victimId, killer: b.dataset.killer });
      if (r.ok && S.settings.mode === 'respawn' && isMe) toast('คุณได้คำใหม่แล้ว ระวังตัวด้วย!');
    }));
  });
}

function tickTimer() {
  const el = document.getElementById('timer');
  if (!el || !S || S.state !== 'playing') return;
  const left = S.round.endsAt - (Date.now() + clockOffset);
  el.textContent = fmtTime(left);
  el.className = 'timer' + (left <= 10_000 ? ' danger' : left <= 60_000 ? ' warn' : '');
}
setInterval(tickTimer, 250);

// ---------------------------------------------------------------- guessing
function renderGuessing() {
  document.body.dataset.rendered = 'guessing';
  const host = isHost();
  const ps = S.players.filter((p) => p.playing);
  const survivors = ps.filter((p) => p.alive);
  const mine = me();
  const reason = { timeup: 'หมดเวลา!', lastone: 'เหลือผู้รอดชีวิตฝั่งเดียวแล้ว!', host: 'หัวห้องจบรอบ' }[S.round.endedReason] || 'จบรอบ';
  const guessButtons = (p) => {
    if (p.guess !== null) return `<div class="center"><span class="chip ${p.guess ? 'pos' : 'neg'}">${p.guess ? '✅ ทายถูก' : '❌ ทายผิด'}</span></div>`;
    if (p.id !== S.me && !host) return '<div class="center muted">กำลังทาย…</div>';
    return `<div class="row"><button class="ok grow" data-guess="${p.id}" data-correct="1">ตอบถูก</button><button class="bad grow" data-guess="${p.id}" data-correct="0">ตอบผิด</button></div>`;
  };
  $app.innerHTML = '';
  $app.appendChild(h(`
    <section class="panel center stack">
      <h1>${reason}</h1>
      <p>ผู้ที่รอดชีวิต <b>พูดคำที่คิดว่าอยู่บนหัวตัวเองออกมา</b> แล้วกดว่าตอบถูกหรือไม่<br/>
      <span class="muted">${S.settings.mode === 'respawn' ? 'ทุกคนได้ทายคำปัจจุบันของตัวเอง' : 'ผู้ที่ตายแล้วไม่ต้องทาย'} · ทายถูกได้ ${fmtPts(S.settings.points.guessRight)} แต้ม</span></p>
    </section>
    ${mine && mine.playing && mine.alive && mine.guess === null ? `
      <section class="panel stack center">
        <h2>ถึงตาคุณทายแล้ว!</h2>
        <p class="muted">คำบนหัวคุณคืออะไร? พูดคำตอบให้เพื่อนฟัง แล้วกดปุ่มตามที่เพื่อนบอก</p>
        ${guessButtons(mine)}
      </section>` : ''}
    <h2>ผู้รอดชีวิต (${survivors.length})</h2>
    <section class="cards">${survivors.map((p) => playerCard(p, { actions: guessButtons(p) })).join('')}</section>
    ${host ? '<div class="mt"><button class="big secondary" id="skip">ข้ามไปดูสรุปคะแนน</button></div>' : ''}
  `));
  $app.querySelectorAll('[data-guess]').forEach((b) => (b.onclick = () => emit('guess', { playerId: b.dataset.guess, correct: b.dataset.correct === '1' })));
  const skip = document.getElementById('skip');
  if (skip) skip.onclick = () => confirm('ข้ามการทายของคนที่ยังไม่กด?') && emit('endRound');
}

// ---------------------------------------------------------------- results
function renderResults() {
  document.body.dataset.rendered = 'results';
  const host = isHost();
  const team = S.settings.mode === 'team';
  const ps = S.players.filter((p) => p.playing).sort((a, b) => b.roundScore - a.roundScore || b.total - a.total);
  const top = ps.length ? ps[0].roundScore : 0;
  const winners = ps.filter((p) => p.roundScore === top);
  let teamHtml = '';
  let headline = `🏆 ${winners.map((w) => esc(w.name)).join(', ')} ชนะรอบนี้ (${fmtPts(top)} แต้ม)`;
  if (team) {
    const sum = (t) => ps.filter((p) => p.team === t).reduce((a, p) => a + p.roundScore, 0);
    const r = sum('red'); const b = sum('blue');
    headline = r === b ? '🤝 เสมอกัน!' : `🏆 ${r > b ? 'ทีมแดง' : 'ทีมฟ้า'} ชนะ!`;
    teamHtml = `<div class="teamscore mt"><div><div class="chip red">ทีมแดง</div><div class="n">${r}</div></div><div><div class="chip blue">ทีมฟ้า</div><div class="n">${b}</div></div></div>`;
  }
  const overall = [...S.players].sort((a, b) => b.total - a.total);
  const guessTxt = (g) => (g === true ? '✅' : g === false ? '❌' : '–');
  $app.innerHTML = '';
  $app.appendChild(h(`
    <section class="panel center">
      <div class="muted">สรุปผลรอบที่ ${S.round.number}</div>
      <div class="winner">${headline}</div>
      ${teamHtml}
    </section>
    <section class="panel">
      <h2>คะแนนรอบนี้</h2>
      <div style="overflow-x:auto">
      <table class="score">
        <thead><tr><th>ผู้เล่น</th><th>คำ</th><th class="num">ฆ่า</th><th class="num">ฆ่าตัวเอง</th><th>สถานะ</th><th>ทาย</th><th class="num">คะแนน</th></tr></thead>
        <tbody>
          ${ps.map((p) => `<tr>
            <td>${team ? `<span class="chip ${p.team}">${p.team === 'red' ? 'แดง' : 'ฟ้า'}</span> ` : ''}${esc(p.name)}</td>
            <td>${esc(p.word)}</td>
            <td class="num">${p.stats.kills}${p.stats.teamKills ? ` <span class="neg">(+${p.stats.teamKills} พวกเดียวกัน)</span>` : ''}</td>
            <td class="num">${p.stats.selfKills}</td>
            <td>${S.settings.mode === 'respawn' ? `ตาย ${p.stats.deaths} ครั้ง` : p.stats.survived ? 'รอด' : 'ตาย'}</td>
            <td>${guessTxt(p.stats.guess)}</td>
            <td class="num ${p.roundScore > 0 ? 'pos' : p.roundScore < 0 ? 'neg' : ''}"><b>${fmtPts(p.roundScore)}</b></td>
          </tr>`).join('')}
        </tbody>
      </table>
      </div>
    </section>
    <section class="panel">
      <h2>คะแนนรวมทุกรอบ</h2>
      <ul class="plist">${overall.map((p, i) => `<li><span>${i + 1}. ${esc(p.name)}</span><b>${p.total}</b></li>`).join('')}</ul>
    </section>
    ${S.round.events.length ? `<section class="panel"><h2>ไทม์ไลน์</h2><ul class="log">${S.round.events.map((e) => `<li><span>${eventText(e)}</span></li>`).join('')}</ul></section>` : ''}
    <div class="stack">
      ${host ? '<button class="big" id="again">เล่นอีกรอบ</button>' : '<p class="muted center">รอหัวห้องเริ่มรอบใหม่…</p>'}
      <div class="center"><button class="ghost small" id="leave">${isHost() ? 'ปิดห้อง' : 'ออกจากห้อง'}</button></div>
    </div>
  `));
  const again = document.getElementById('again');
  if (again) again.onclick = () => emit('backToLobby');
  document.getElementById('leave').onclick = leaveRoom;
}

// ---------------------------------------------------------------- rules
document.getElementById('rulesBtn').onclick = () => {
  const pts = S?.settings.points || meta.defaultPoints;
  openModal(`
    <h2>กติกาเกมคำต้องห้าม</h2>
    <ol class="rules">
      <li>ทุกคนได้รับ "คำต้องห้าม" คนละคำ ทุกคนเห็นคำของเพื่อน แต่ <b>มองไม่เห็นคำของตัวเอง</b></li>
      <li>ระหว่างคุยกัน ใครเผลอพูดคำบนหัวตัวเองถือว่า <b>ตาย</b> ใครก็ได้กดปุ่ม "พูดคำตัวเองแล้ว!" แล้วเลือกว่าใครเป็นคนฆ่า</li>
      <li>ถ้าไม่มีใครชักนำ แต่พูดออกมาเอง ให้เลือก "ฆ่าตัวตาย"</li>
      <li>เมื่อหมดเวลา ผู้ที่รอดชีวิตต้องทายคำบนหัวตัวเอง แล้วกด "ตอบถูก" หรือ "ตอบผิด"</li>
      <li>กดผิด? หัวห้องหรือคนที่กดสามารถกด "ยกเลิก" ในรายการเหตุการณ์ได้</li>
    </ol>
    <h3>การนับคะแนน</h3>
    <ul class="rules">
      ${Object.keys(POINT_LABELS).map((k) => `<li>${POINT_LABELS[k]}: <b>${fmtPts(pts[k] ?? 0)}</b></li>`).join('')}
    </ul>
    <h3>โหมดเกม</h3>
    <ul class="rules">${meta.modes.map((m) => `<li><b>${esc(m.name)}</b> — ${esc(m.desc)}</li>`).join('')}</ul>
    <p class="muted">โหมดเกิดใหม่ไม่มีคะแนนรอดชีวิต แต่ทุกคนได้ทายคำสุดท้ายของตัวเอง</p>
    <button class="big secondary mt" data-close>ปิด</button>
  `);
};

init();
