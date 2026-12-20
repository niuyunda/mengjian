// UI and wiring. One phone hosts (keeps the game in localStorage and relays views),
// every phone — the host's too — renders the same screens from a view object.

import {
  COLORS, newGame, join, claim, apply, viewFor, hostPlayerId, MIN_PLAYERS, MAX_PLAYERS,
} from './game.js';
import { hostRoom, joinRoom } from './net.js';

/* ------------------------------------ basics ------------------------------------ */

const params = new URLSearchParams(location.search);
const LOCAL = params.get('net') === 'local';
// In local test mode every tab is its own "phone", so identity lives in sessionStorage.
const box = LOCAL ? sessionStorage : localStorage;
const store = {
  get(k, d = null) {
    try { return JSON.parse(box.getItem(k)) ?? d; } catch { return d; }
  },
  set(k, v) { box.setItem(k, JSON.stringify(v)); },
  del(k) { box.removeItem(k); },
};
const K = { device: 'mt-device', profile: 'mt-profile', session: 'mt-session', host: 'mt-host' };

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const randomId = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now());
const tick = () => navigator.vibrate?.(8);

const devicePid = store.get(K.device) || randomId();
store.set(K.device, devicePid);

const ROOMS = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(String);
const validRoom = (r) => ROOMS.includes(String(r));
const roomUrl = (room) => `${location.pathname}?room=${room}${LOCAL ? '&net=local' : ''}`;

const S = {
  screen: 'home', // home | connecting | choose | game
  role: null, // host | client
  room: null,
  myId: null,
  view: null,
  conn: 'connecting',
  choose: null,
  sheet: null, // history | menu
  boardOpen: false,
  prefill: '',
  profile: store.get(K.profile) || { name: '', color: COLORS[Math.floor(Math.random() * 8)].key },
  ui: { key: '', own: [], vote: null, answer: null, editing: false, editOwn: false },
};
let H = null; // host runtime: { state, conns: Map(connId -> playerId), net, everOpen, fresh, tried, retryTimer }
let C = null; // client link

/* ------------------------------------ host ------------------------------------ */

function persistHost() {
  store.set(K.host, { state: H.state });
  store.set(K.session, { room: H.state.room, role: 'host' });
}

function onlineMap() {
  const o = { [hostPlayerId(H.state)]: true };
  for (const id of H.conns.values()) o[id] = true;
  return o;
}

function broadcast() {
  const s = H.state;
  for (const [cid, id] of H.conns) {
    if (!s.players.some((p) => p.id === id)) {
      H.net?.send(cid, { t: 'kicked' });
      H.conns.delete(cid);
    }
  }
  persistHost();
  const online = onlineMap();
  for (const [cid, id] of H.conns) H.net?.send(cid, { t: 'state', view: viewFor(s, id, online) });
  setView(viewFor(s, S.myId, online));
}

function bind(cid, id) {
  for (const [c, p] of [...H.conns]) {
    if (p === id && c !== cid) {
      H.conns.delete(c);
      H.net.drop(c);
    }
  }
  H.conns.set(cid, id);
  H.net.send(cid, { t: 'welcome', id });
  broadcast();
}

function sendChoose(cid) {
  const s = H.state;
  const online = onlineMap();
  const offline = s.players.filter((p) => !online[p.id]).map(({ id, name, color }) => ({ id, name, color }));
  H.net.send(cid, {
    t: 'choose', offline, canJoin: s.phase === 'clue' && s.players.length < MAX_PLAYERS, phase: s.phase,
  });
}

function hostMessage(cid, msg) {
  const s = H.state;
  switch (msg.t) {
    case 'hello': {
      const known = s.players.some((p) => p.pid === msg.pid);
      if (!known && s.phase !== 'lobby') return sendChoose(cid);
      const r = join(s, { pid: msg.pid, name: msg.name, color: msg.color });
      if (r.error) return H.net.send(cid, { t: 'error', text: r.error, fatal: true });
      return bind(cid, r.id);
    }
    case 'join-new': {
      const r = join(s, { pid: msg.pid, name: msg.name, color: msg.color });
      if (r.error) {
        H.net.send(cid, { t: 'error', text: r.error });
        return sendChoose(cid);
      }
      return bind(cid, r.id);
    }
    case 'claim': {
      if (onlineMap()[msg.playerId]) {
        H.net.send(cid, { t: 'error', text: '这位玩家还在线，不能接管' });
        return sendChoose(cid);
      }
      const r = claim(s, { pid: msg.pid, playerId: msg.playerId });
      if (r.error) return H.net.send(cid, { t: 'error', text: r.error });
      return bind(cid, r.id);
    }
    case 'act': {
      const id = H.conns.get(cid);
      if (!id) return undefined;
      const err = apply(s, id, msg.action || {});
      if (err) H.net.send(cid, { t: 'error', text: err });
      return broadcast();
    }
    case 'leave': {
      const id = H.conns.get(cid);
      H.conns.delete(cid);
      if (id && s.phase === 'lobby') s.players = s.players.filter((p) => p.id !== id);
      return broadcast();
    }
    default:
      return undefined;
  }
}

function connectHost() {
  clearTimeout(H.retryTimer);
  H.net?.close();
  H.net = hostRoom(H.state.room, {
    local: LOCAL,
    onMessage: hostMessage,
    onLeave: (cid) => {
      if (H.conns.delete(cid)) broadcast();
    },
    onPing: (cid) => {
      if (!H.conns.has(cid)) H.net.send(cid, { t: 'who' });
    },
    onStatus: (st) => {
      if (st === 'open') {
        H.everOpen = true;
        H.fresh = false;
        S.conn = 'open';
      } else if (st === 'taken') {
        if (H.fresh) {
          // That number is in use by another table: take the next free one.
          H.tried.add(H.state.room);
          const next = ROOMS.find((r) => !H.tried.has(r));
          if (!next) {
            H.net.close();
            toast('1–9 号房间都被占用了，稍后再试');
            leave(true);
            return;
          }
          H.state.room = next;
          S.room = next;
          history.replaceState(null, '', roomUrl(next));
          connectHost();
          broadcast();
          return;
        }
        // Our own previous page may still hold the number for a few seconds after a reload.
        S.conn = 'connecting';
        H.retryTimer = setTimeout(connectHost, 3000);
      } else if (st === 'retry' && !H.everOpen) {
        S.conn = 'connecting';
        H.retryTimer = setTimeout(connectHost, 4000);
      }
      renderTop();
    },
  });
}

function beginHost(state, fresh) {
  C?.close();
  C = null;
  H = {
    state, conns: new Map(), net: null, everOpen: false, fresh, tried: new Set(),
  };
  S.role = 'host';
  S.room = state.room;
  S.myId = hostPlayerId(state);
  S.conn = 'connecting';
  history.replaceState(null, '', roomUrl(state.room));
  connectHost();
  broadcast();
}

/* ------------------------------------ client ------------------------------------ */

function clientMessage(msg) {
  switch (msg.t) {
    case 'who':
      if (S.screen !== 'choose') C.send({ t: 'hello', pid: devicePid, ...S.profile });
      break;
    case 'welcome':
      S.myId = msg.id;
      store.set(K.session, { room: S.room, role: 'client', playerId: msg.id });
      break;
    case 'state':
      setView(msg.view);
      break;
    case 'choose':
      S.choose = msg;
      S.screen = 'choose';
      render();
      break;
    case 'error':
      toast(msg.text);
      if (msg.fatal) leave(true);
      break;
    case 'kicked':
      toast('你已被房主移出房间');
      leave(true);
      break;
    default:
  }
}

function beginClient(room) {
  C?.close();
  S.role = 'client';
  S.room = room;
  S.screen = 'connecting';
  S.view = null;
  S.conn = 'connecting';
  store.set(K.session, { room, role: 'client' });
  history.replaceState(null, '', roomUrl(room));
  C = joinRoom(room, {
    local: LOCAL,
    onOpen: () => C.send({ t: 'hello', pid: devicePid, ...S.profile }),
    onMessage: clientMessage,
    onStatus: (st) => {
      S.conn = st;
      if (S.screen === 'connecting') render();
      else renderTop();
    },
  });
  render();
}

/* ------------------------------------ actions ------------------------------------ */

function act(action) {
  if (S.role === 'host') {
    const err = apply(H.state, S.myId, action);
    if (err) toast(err);
    broadcast();
  } else {
    C?.send({ t: 'act', action });
  }
}

function readProfile() {
  const el = $('#nameInput');
  if (el) S.profile.name = el.value.trim().slice(0, 12);
  store.set(K.profile, S.profile);
  if (!S.profile.name) {
    toast('先写下你的名字');
    el?.focus();
    return false;
  }
  return true;
}

function createRoom() {
  if (!readProfile()) return;
  // Lowest free number first, so a regular group usually ends up in room 1.
  const s = newGame('1', devicePid);
  join(s, { pid: devicePid, ...S.profile });
  beginHost(s, true);
}

function joinRoomNo(room) {
  if (!readProfile()) return;
  beginClient(room);
}

async function leave(silent) {
  if (S.role === 'host') {
    if (!silent && !(await ask('你是房主。离开后房间会关闭，其他人无法继续。', '关闭房间', true))) return;
    H?.net?.close();
    H = null;
    store.del(K.host);
  } else if (C) {
    C.send({ t: 'leave' });
    const c = C;
    setTimeout(() => c.close(), 200);
    C = null;
  }
  store.del(K.session);
  Object.assign(S, {
    role: null, view: null, sheet: null, screen: 'home', prefill: '',
  });
  history.replaceState(null, '', location.pathname + (LOCAL ? '?net=local' : ''));
  render();
}

/* ------------------------------------ view changes ------------------------------------ */

function setView(v) {
  const prev = S.view;
  S.view = v;
  S.screen = 'game';
  const key = v.round ? `${v.round.n}-${v.phase}` : v.phase;
  if (S.ui.key !== key) {
    const mine = v.round?.mine;
    S.ui = {
      key,
      own: mine?.own ? [...mine.own] : [],
      vote: mine?.vote ?? null,
      answer: mine?.answer ?? null,
      editing: v.phase === 'fix',
      editOwn: v.phase === 'fix',
    };
    S.boardOpen = false;
    if (prev && prev.phase !== v.phase) buzz(v);
  }
  render();
}

function buzz(v) {
  const mine = (v.phase === 'clue' && v.round.storyteller === v.me)
    || v.phase === 'vote' || v.phase === 'reveal'
    || (v.phase === 'fix' && v.round.needFix.includes(v.me));
  if (mine) navigator.vibrate?.(v.phase === 'reveal' ? [40, 60, 40] : 50);
}

let wakeLock = null;
async function keepAwake() {
  if (wakeLock || !('wakeLock' in navigator) || S.screen !== 'game') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* not allowed right now */ }
}
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && keepAwake());

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

/** A parchment confirm dialog instead of the browser's grey one. Resolves true/false. */
let modalDone = null;
function ask(text, okLabel = '确定', danger = false) {
  modalDone?.(false);
  const el = $('#modal');
  el.hidden = false;
  el.innerHTML = `<div class="backdrop" data-act="modal-no"></div>
    <div class="dialog panel" role="alertdialog" aria-modal="true">
      <p>${esc(text)}</p>
      <div class="dialog-btns"><button class="btn" data-act="modal-no">取消</button>
      <button class="btn ${danger ? 'danger' : 'primary'}" data-act="modal-yes">${esc(okLabel)}</button></div>
    </div>`;
  return new Promise((res) => {
    modalDone = (v) => {
      modalDone = null;
      el.hidden = true;
      el.innerHTML = '';
      res(v);
    };
  });
}

/* ------------------------------------ art ------------------------------------ */

function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const f = (v) => Math.max(0, Math.min(255, Math.round(amt < 0 ? v * (1 + amt) : v + (255 - v) * amt)));
  return '#' + [n >> 16, (n >> 8) & 255, n & 255].map(f).map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Gradients for the wooden rabbits, one per colour, in the rabbit's own coordinates. */
function installDefs() {
  const defs = COLORS.map(({ key, hex }) => `
    <radialGradient id="rb-${key}" gradientUnits="userSpaceOnUse" cx="25" cy="24" r="38" fx="29" fy="17">
      <stop offset="0" stop-color="${shade(hex, 0.38)}"/>
      <stop offset="0.5" stop-color="${hex}"/>
      <stop offset="1" stop-color="${shade(hex, -0.62)}"/>
    </radialGradient>`).join('');
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('width', '0');
  el.setAttribute('height', '0');
  el.setAttribute('aria-hidden', 'true');
  el.style.position = 'absolute';
  el.innerHTML = `<defs>${defs}
    <radialGradient id="stone" cx="40%" cy="35%" r="75%">
      <stop offset="0" stop-color="#fbf1da"/><stop offset="0.7" stop-color="#dcc79c"/><stop offset="1" stop-color="#a98d5c"/>
    </radialGradient>
    <radialGradient id="stoneGold" cx="40%" cy="35%" r="75%">
      <stop offset="0" stop-color="#fff4c8"/><stop offset="0.55" stop-color="#e3b75a"/><stop offset="1" stop-color="#8f6421"/>
    </radialGradient>
    <linearGradient id="carrot" x1="0" x2="1"><stop offset="0" stop-color="#f08a2c"/><stop offset="1" stop-color="#b8520e"/></linearGradient>
  </defs>`;
  document.body.prepend(el);
}

/** A sitting wooden rabbit, drawn in a 48×56 box, base centre near (24, 50). */
function rabbitShapes(key) {
  return `<ellipse cx="24" cy="52.5" rx="17" ry="3.2" fill="rgba(0,0,0,.38)"/>
    <g fill="url(#rb-${key})">
      <path d="M26.5 21C24.5 13 24.6 5 27.6 2.2c2.6-1.6 4.4 4 4 11.5z"/>
      <path d="M30.5 19.5c.2-7.8 2.2-15.6 5.8-16.8 3-.6 2.8 7.2-.4 14.4z"/>
      <circle cx="33" cy="23" r="8.6"/>
      <path d="M7.5 50.5C3.6 44 5 33.5 13 29.3c6-3 14-2.2 18.2 2.2 3.8 4 5.6 10 5.8 15h3.2c2 0 3 1.6 2.2 4z"/>
      <circle cx="7.8" cy="38.5" r="4.4"/>
    </g>
    <path d="M13.5 47c-1.6-5.5.6-10 5.6-11.6" fill="none" stroke="rgba(0,0,0,.22)" stroke-width="1.2" stroke-linecap="round"/>
    <ellipse cx="30.5" cy="18.5" rx="3.2" ry="2" fill="rgba(255,255,255,.42)"/>
    <ellipse cx="17" cy="32.5" rx="6.5" ry="2.3" fill="rgba(255,255,255,.22)" transform="rotate(-20 17 32.5)"/>
    <circle cx="36.4" cy="22" r="1.15" fill="rgba(20,5,0,.6)"/>`;
}

function rabbit(key, size = 26, cls = '') {
  return `<svg class="rabbit ${cls}" width="${Math.round(size * 48 / 56)}" height="${size}" viewBox="0 0 48 56" aria-hidden="true">${rabbitShapes(key || 'slate')}</svg>`;
}

function who(p, extra = '') {
  if (!p) return '<span class="who muted">已离开</span>';
  return `<span class="who">${rabbit(p.color, 24)}<b>${esc(p.name)}</b>${extra}</span>`;
}

/** Procedural dreamscape for a face-up card, so every number has its own picture. */
function cardArt(num, total) {
  const h = (num * 137 + total * 29) % 360;
  return `style="--h1:${h};--h2:${(h + 70) % 360};--h3:${(h + 200) % 360}"`;
}

function icon(name) {
  const paths = {
    history: '<path d="M5 4h11l3 3v13H5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M8 10h8M8 14h8M8 18h5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  };
  return `<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">${paths[name]}</svg>`;
}

/* ------------------------------------ pre-game screens ------------------------------------ */

function colorPicker(taken = new Set(), mine = S.profile.color) {
  return `<div class="swatches">${COLORS.map((c) => {
    const busy = taken.has(c.key) && c.key !== mine;
    return `<button class="swatch ${c.key === mine ? 'on' : ''}" data-act="color" data-color="${c.key}" ${busy ? 'disabled' : ''} aria-label="${c.name}">${rabbit(c.key, 36)}</button>`;
  }).join('')}</div>`;
}

function homeHTML() {
  const sess = store.get(K.session);
  const me = S.profile;
  return {
    html: `<section class="panel home">
      <div class="crest">${rabbit(me.color, 78, 'hero-rabbit')}</div>
      <h1>梦笺</h1>
      <p class="sub">看图说故事 · 手机投票计分</p>
      <label class="field"><span>名字</span>
        <input id="nameInput" maxlength="12" autocomplete="nickname" placeholder="例如：小鹿" value="${esc(me.name)}"></label>
      <div class="field"><span>你的兔子</span>${colorPicker()}</div>
    </section>
    <section class="panel">
      <h2 class="center-text">加入房间</h2>
      <p class="muted center-text">点房主告诉你的房间号</p>
      <div class="keypad">${ROOMS.map((r) => `<button class="key ${S.prefill === r ? 'hint' : ''}" data-act="join" data-room="${r}">${r}</button>`).join('')}</div>
      ${sess?.room ? `<button class="link" data-act="resume">回到刚才的 ${esc(sess.room)} 号房间</button>` : ''}
    </section>`,
    dock: '<button class="btn primary big" data-act="create">我来开房间</button>',
  };
}

function connectingHTML() {
  const msg = {
    connecting: '正在连接…',
    lost: '连接中断，正在重试…',
    noroom: '这个房间还没开：等房主开好后会自动连上。',
    open: '已连上，等房主回应…',
  }[S.conn];
  return {
    html: `<section class="panel center">
      <div class="hopper">${rabbit(S.profile.color, 64)}</div>
      <h2><span class="medal small">${esc(S.room)}</span> 号房间</h2>
      <p>${msg}</p>
    </section>`,
    dock: '<button class="btn" data-act="leave">返回</button>',
  };
}

function chooseHTML() {
  const ch = S.choose;
  return {
    html: `<section class="panel">
      <h2>游戏已经开始了</h2>
      <p>换了手机或清过浏览器？选回你自己：</p>
      <div class="choose-list">
        ${ch.offline.length ? ch.offline.map((p) => `<button class="choice" data-act="claim" data-id="${p.id}">${who(p)}<span>是我</span></button>`).join('')
    : '<p class="muted">现在没有离线的玩家。</p>'}
      </div>
      ${ch.canJoin ? '' : '<p class="muted">这一轮正在投票，新玩家请等下一轮开始再加入。</p>'}
    </section>`,
    dock: `${ch.canJoin ? '<button class="btn primary" data-act="join-new">作为新玩家加入</button>' : ''}<button class="btn" data-act="leave">返回</button>`,
  };
}

/* ------------------------------------ game phases ------------------------------------ */

const P = (id) => S.view.players.find((p) => p.id === id);
const amHost = () => S.view.hostId === S.view.me;
const names = (ids) => ids.map((id) => esc(P(id)?.name || '?')).join('、');

function gameHTML() {
  const v = S.view;
  const out = {
    lobby: lobbyHTML, clue: clueHTML, vote: voteHTML, fix: fixHTML, reveal: revealHTML, end: endHTML,
  }[v.phase](v);
  if (S.role === 'client' && S.conn !== 'open') {
    out.html = `<div class="banner">${S.conn === 'noroom' ? '房主离线了，等他回来…' : '与房主断开，正在重连…'}</div>${out.html}`;
  }
  return out;
}

function roundHead(v) {
  const st = P(v.round.storyteller);
  return `<div class="round-head"><span class="ribbon-tag">第 ${v.round.n} 轮</span>
    <span class="muted">说书人</span>${who(st)}</div>`;
}

function lobbyHTML(v) {
  const host = amHost();
  const me = P(v.me);
  const taken = new Set(v.players.map((p) => p.color));
  const need = MIN_PLAYERS - v.players.length;
  return {
    html: `<section class="panel lobby">
      <div class="room-hero"><span class="medal">${esc(v.room)}</span>
        <div><h2>${esc(v.room)} 号房间</h2><p class="muted">让大家在首页点 <b>${esc(v.room)}</b> 加入</p></div></div>
      <ol class="seats">
        ${v.players.map((p, i) => `<li class="${p.id === v.me ? 'me' : ''}">
          <span class="seat-no">${i + 1}</span>${who(p)}
          ${p.id === v.hostId ? '<em class="tag">房主</em>' : ''}
          <i class="dot ${p.online ? 'on' : ''}" title="${p.online ? '在线' : '离线'}"></i>
          ${host && v.players.length > 1 ? `<span class="seat-tools">
            <button data-act="move" data-id="${p.id}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="上移">▲</button>
            <button data-act="move" data-id="${p.id}" data-dir="1" ${i === v.players.length - 1 ? 'disabled' : ''} aria-label="下移">▼</button>
            ${p.id !== v.hostId ? `<button data-act="remove" data-id="${p.id}" aria-label="移出">✕</button>` : '<span class="tool-gap"></span>'}</span>` : ''}
        </li>`).join('')}
        ${need > 0 ? Array.from({ length: need }, () => '<li class="empty"><span class="seat-no">·</span><span class="muted">等待加入…</span></li>').join('') : ''}
      </ol>
      <p class="muted small-print">按座位顺序轮流当说书人${host ? '，用 ▲▼ 按实际座位排好' : ''}。</p>
      <details class="profile"><summary>改我的名字和兔子</summary>
        <input id="lobbyName" maxlength="12" value="${esc(me?.name)}" data-change="rename">
        ${colorPicker(taken, me?.color)}
      </details>
      ${host ? `<div class="target"><span>目标分数</span>
          <button class="step" data-act="target" data-delta="-5" aria-label="减少">−</button>
          <b>${v.settings.target}</b>
          <button class="step" data-act="target" data-delta="5" aria-label="增加">＋</button></div>` : ''}
    </section>`,
    dock: host
      ? `<button class="btn primary big" data-act="start" ${need > 0 ? 'disabled' : ''}>${need > 0 ? `还差 ${need} 人才能开始` : `开始游戏 · ${v.players.length} 人`}</button>`
      : `<p class="dock-note">等房主开始 · 目标 ${v.settings.target} 分</p>`,
  };
}

function clueHTML(v) {
  const r = v.round;
  const st = P(r.storyteller);
  const mine = r.storyteller === v.me;
  if (mine) {
    return {
      html: `<section class="panel phase">${roundHead(v)}
        <div class="hero-card"><div class="card-back"></div>${rabbit(st.color, 58, 'peek')}</div>
        <h2 class="center-text">轮到你当说书人</h2>
        <ol class="steps">
          <li>选一张手牌，说一句线索</li>
          <li>收齐大家的牌，和你的一起洗混</li>
          <li>正面朝上排成一排，从左到右 <b>1–${r.total}</b> 号</li>
        </ol>
      </section>`,
      dock: '<button class="btn primary big" data-act="ready">牌摆好了 · 开始投票</button>',
    };
  }
  return {
    html: `<section class="panel phase">${roundHead(v)}
      <div class="hero-card"><div class="card-back"></div>${rabbit(st?.color, 58, 'peek')}</div>
      <h2 class="center-text">听 ${esc(st?.name)} 说线索</h2>
      <p class="center-text">挑${r.perPlayer === 2 ? '两张' : '一张'}最贴近的手牌，背面朝上交给 ${esc(st?.name)}。</p>
    </section>`,
    dock: `<p class="dock-note">${esc(st?.name)} 摆好 ${r.total} 张牌后自动开始投票</p>
      ${amHost() && !st?.online ? '<button class="btn small-btn" data-act="ready">说书人掉线了，由我开始投票</button>' : ''}`,
  };
}

function tokens(total, {
  selected = [], disabled = [], marked = [], act,
}) {
  let html = '<div class="tokens">';
  for (let n = 1; n <= total; n++) {
    const cls = [selected.includes(n) ? 'sel' : '', marked.includes(n) ? 'marked' : ''].join(' ');
    html += `<button class="token ${cls}" data-act="${act}" data-n="${n}" ${disabled.includes(n) ? 'disabled' : ''}><span>${n}</span></button>`;
  }
  return html + '</div>';
}

/** Row of rabbits: upright and ticked when that player has submitted. */
function progress(v) {
  const r = v.round;
  return `<div class="progress">
    ${r.ids.map((id) => {
    const p = P(id);
    const done = r.submitted.includes(id);
    return `<span class="pr ${done ? 'done' : ''} ${p && !p.online ? 'off' : ''}">${rabbit(p?.color, 34)}<small>${esc(p?.name || '?')}</small>${done ? '<i class="check">✓</i>' : ''}</span>`;
  }).join('')}</div>`;
}

function waitingFor(v) {
  const r = v.round;
  const left = r.ids.filter((id) => !r.submitted.includes(id));
  return left.length ? `等 ${names(left)}` : '';
}

function voteHTML(v) {
  const r = v.round;
  const isSt = r.storyteller === v.me;
  const ui = S.ui;
  const head = roundHead(v);
  if (!r.ids.includes(v.me)) {
    return {
      html: `<section class="panel phase">${head}<h2>这一轮你先旁观</h2><p>你是这一轮开始后才加入的，下一轮就能参加。</p>${progress(v)}</section>`,
      dock: `<p class="dock-note">${waitingFor(v)}</p>`,
    };
  }
  if (r.mine && !ui.editing) {
    const sealed = isSt
      ? `<p class="muted">你的牌</p><div class="token big sel static"><span>${r.mine.answer}</span></div>`
      : `<div class="sealed-row"><div><p class="muted">我的牌</p>${r.mine.own.map((n) => `<div class="token static"><span>${n}</span></div>`).join('')}</div>
         <div class="arrow">→</div>
         <div><p class="muted">我投</p><div class="token big sel static"><span>${r.mine.vote}</span></div></div></div>`;
    return {
      html: `<section class="panel phase">${head}
        <div class="sealed">${sealed}<p class="muted small-print">揭晓前都可以修改</p>
        <button class="btn small-btn" data-act="edit">修改</button></div>
        ${progress(v)}</section>`,
      dock: `<p class="dock-note">已提交 · ${waitingFor(v) || '马上揭晓'}</p>`,
    };
  }
  if (isSt) {
    return {
      html: `<section class="panel phase">${head}
        <h2>你的牌是几号？</h2><p class="muted">只有你看得到。</p>
        ${tokens(r.total, { selected: ui.answer ? [ui.answer] : [], act: 'pick-answer' })}
        ${progress(v)}</section>`,
      dock: `<button class="btn primary big" data-act="submit" ${ui.answer ? '' : 'disabled'}>${ui.answer ? `确认是 ${ui.answer} 号` : '先选你的牌号'}</button>`,
    };
  }
  const ownDone = ui.own.length === r.perPlayer;
  const showOwn = !ownDone || ui.editOwn;
  const step1 = showOwn
    ? `<div class="stepbox active"><h2><span class="badge">1</span>${r.perPlayer === 2 ? '我的两张牌是' : '我的牌是'}</h2>
        ${tokens(r.total, { selected: ui.own, act: 'pick-own' })}</div>`
    : `<button class="stepbox done" data-act="edit-own"><span class="badge">1</span>我的牌
        ${ui.own.map((n) => `<b class="num">${n}</b>`).join('')} 号<span class="change">改</span></button>`;
  const step2 = `<div class="stepbox ${showOwn ? 'locked' : 'active'}"><h2><span class="badge">2</span>说书人的牌是</h2>
      ${tokens(r.total, {
    selected: ui.vote ? [ui.vote] : [], disabled: showOwn ? Array.from({ length: r.total }, (_, i) => i + 1) : ui.own, marked: ui.own, act: 'pick-vote',
  })}</div>`;
  const ready = ownDone && ui.vote && !ui.own.includes(ui.vote);
  return {
    html: `<section class="panel phase">${head}${step1}${step2}${progress(v)}</section>`,
    dock: `<button class="btn primary big" data-act="submit" ${ready ? '' : 'disabled'}>${ready ? `投给 ${ui.vote} 号` : (ownDone ? '再选你要投的牌' : '先选你自己的牌')}</button>`,
  };
}

function fixHTML(v) {
  const r = v.round;
  const mineToFix = r.needFix.includes(v.me);
  const lines = r.conflicts.map((c) => `<li><b class="num">${c.num}</b> 号同时被 ${names(c.ids)} 认领</li>`).join('');
  const head = `<section class="panel phase">${roundHead(v)}<h2>牌号撞了</h2><ul class="conflicts">${lines}</ul>`;
  if (!mineToFix) {
    return { html: `${head}<p class="muted">已经投的票不变，只需要他们重新确认自己的牌号。</p></section>`, dock: `<p class="dock-note">等 ${names(r.needFix)} 确认</p>` };
  }
  const ui = S.ui;
  if (r.storyteller === v.me) {
    return {
      html: `${head}<p>再看一眼桌上，你的牌是几号？</p>${tokens(r.total, { selected: ui.answer ? [ui.answer] : [], act: 'pick-answer' })}</section>`,
      dock: `<button class="btn primary big" data-act="fix" ${ui.answer ? '' : 'disabled'}>确认是 ${ui.answer ?? '?'} 号</button>`,
    };
  }
  return {
    html: `${head}<p>再看一眼桌上，你的牌是几号？（你投的 <b class="num">${r.mine.vote}</b> 号不变）</p>
      ${tokens(r.total, { selected: ui.own, disabled: [r.mine.vote], act: 'pick-own' })}</section>`,
    dock: `<button class="btn primary big" data-act="fix" ${ui.own.length === r.perPlayer ? '' : 'disabled'}>确认</button>`,
  };
}

function revealHTML(v) {
  const r = v.round;
  const res = r.result;
  const head = { none: '没有人猜中！', all: '全都猜中了！', some: `${res.correctIds.length} 人猜中` }[res.outcome];
  const subline = res.outcome === 'some' ? '说书人和猜中的人各得 3 分' : '说书人 0 分，其他人各得 2 分';
  const cards = Array.from({ length: r.total }, (_, i) => i + 1).map((n) => {
    const owner = P(res.owners[n]);
    const voters = Object.entries(res.votes).filter(([, x]) => x === n).map(([id]) => P(id));
    const isAnswer = n === res.answer;
    return `<div class="rcard ${isAnswer ? 'answer' : ''}">
      <div class="face" ${cardArt(n, r.total)}><span class="corner">${n}</span>
        ${isAnswer ? '<span class="ribbon">答案</span>' : ''}</div>
      <div class="voters">${voters.map((p) => rabbit(p?.color, 24)).join('')}</div>
      <div class="owner">${owner ? esc(owner.name) : '?'}</div>
    </div>`;
  }).join('');
  const order = [...r.ids].sort((a, b) => (res.gains[b] || 0) - (res.gains[a] || 0));
  const gains = order.map((id) => {
    const p = P(id);
    const g = res.gains[id] || 0;
    const why = (res.lines[id] || []).filter((l) => l.pts > 0).map((l) => `${esc(l.why)} +${l.pts}`).join('，')
      || (id === r.storyteller ? '本轮没得分' : '没猜中，也没骗到票');
    return `<li class="${id === v.me ? 'me' : ''}">${who(p, id === r.storyteller ? '<em class="tag">说书人</em>' : '')}
      <b class="plus ${g ? '' : 'zero'}">+${g}</b><span class="total">${p?.score ?? ''}</span><span class="why">${why}</span></li>`;
  }).join('');
  const canNext = r.storyteller === v.me || amHost();
  const done = v.winners.length > 0;
  return {
    html: `<section class="panel phase reveal">${roundHead(v)}
      <h2 class="outcome">${head}</h2><p class="muted center-text">${subline}</p>
      <div class="table-cards">${cards}</div>
      <ul class="gains">${gains}</ul>
      ${done ? `<p class="win-note">${names(v.winners)} 到达 ${v.settings.target} 分！</p>` : ''}
    </section>`,
    dock: canNext
      ? `<button class="btn primary big" data-act="next">${done ? '看最终排名' : '下一轮'}</button>`
      : `<p class="dock-note">等 ${esc(P(r.storyteller)?.name)} 开始下一轮</p>`,
  };
}

function endHTML(v) {
  const ranked = [...v.players].sort((a, b) => b.score - a.score);
  let place = 0;
  let last = null;
  const rows = ranked.map((p, i) => {
    if (p.score !== last) {
      place = i + 1;
      last = p.score;
    }
    return `<li class="place-${place} ${p.id === v.me ? 'me' : ''}"><span class="rank">${place}</span>${who(p)}<b>${p.score}</b></li>`;
  }).join('');
  const champs = ranked.filter((p) => p.score === ranked[0].score);
  return {
    html: `<section class="panel phase end">
      <div class="podium">${champs.map((p) => rabbit(p.color, 86, 'champ')).join('')}<div class="plinth"></div></div>
      <h2>${names(champs.map((p) => p.id))} 获胜</h2>
      <p class="muted center-text">共 ${v.history.length} 轮</p>
      <ol class="ranking">${rows}</ol>
      <button class="link" data-act="sheet" data-sheet="history">看每一轮的记录</button>
    </section>`,
    dock: amHost() ? '<button class="btn primary big" data-act="restart">再来一局</button>' : '<p class="dock-note">等房主开始新的一局</p>',
  };
}

/* ------------------------------------ score track ------------------------------------ */

const COLS = 8;
const STEP_X = 52;
const STEP_Y = 60;
const PAD = 30;
const board = { cells: 0, rabbits: new Map(), lastFloat: '' };

function cellXY(i) {
  const row = Math.floor(i / COLS);
  const c = i % COLS;
  const col = row % 2 ? COLS - 1 - c : c;
  return [PAD + col * STEP_X, PAD + row * STEP_Y];
}

function buildBoard(wrap, cells, target) {
  const rows = Math.ceil(cells / COLS);
  const w = PAD * 2 + (COLS - 1) * STEP_X;
  const h = PAD * 2 + (rows - 1) * STEP_Y + 4;
  const pts = Array.from({ length: cells }, (_, i) => cellXY(i).join(',')).join(' ');
  let stones = '';
  for (let i = 0; i < cells; i++) {
    const [x, y] = cellXY(i);
    const gold = i % 5 === 0;
    stones += `<g class="stone">
      <ellipse cx="${x}" cy="${y + 3}" rx="18" ry="16" fill="rgba(40,20,5,.35)"/>
      <circle cx="${x}" cy="${y}" r="17" fill="url(#${gold ? 'stoneGold' : 'stone'})" stroke="#7d5b2c" stroke-width="1"/>
      <text x="${x}" y="${y + 4.5}" text-anchor="middle">${i === 0 ? '起' : i}</text>
      ${i === target ? `<g transform="translate(${x + 8} ${y - 30}) rotate(25)"><path d="M0 0c3 4 3 14 0 20-3-6-3-16 0-20z" fill="url(#carrot)"/><path d="M0 1c-3-4-6-4-7-2M0 1c0-4 1-6 3-7M0 1c3-3 6-3 7-1" stroke="#4f8a2a" stroke-width="2" fill="none" stroke-linecap="round"/></g>` : ''}
    </g>`;
  }
  wrap.querySelector('.track').innerHTML = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="记分轨">
    <polyline points="${pts}" fill="none" stroke="#6f8f3a" stroke-opacity=".35" stroke-width="30" stroke-linejoin="round" stroke-linecap="round"/>
    <polyline points="${pts}" fill="none" stroke="#c9a96b" stroke-opacity=".7" stroke-width="20" stroke-linejoin="round" stroke-linecap="round"/>
    <polyline points="${pts}" fill="none" stroke="#8a6a3a" stroke-opacity=".55" stroke-width="1.5" stroke-dasharray="3 5"/>
    ${stones}<g class="rabbits"></g><g class="floats"></g></svg>`;
  board.cells = cells;
  board.rabbits.clear();
}

function place(g, x, y) {
  g.style.transform = `translate(${x}px, ${y}px)`;
  g.pos = [x, y];
}

/** Hops a rabbit cell by cell from its current spot to `dest`. */
function hop(g, from, to, dest, delay) {
  const frames = [g.pos];
  const dir = to > from ? 1 : -1;
  if (from !== to && Math.abs(to - from) <= 20) {
    for (let k = from + dir; k !== to; k += dir) {
      const [x, y] = cellXY(k);
      frames.push([x, y + 6]);
    }
  }
  frames.push(dest);
  const kf = [];
  frames.forEach((p, i) => {
    if (i > 0) {
      const q = frames[i - 1];
      kf.push({ transform: `translate(${(p[0] + q[0]) / 2}px, ${Math.min(p[1], q[1]) - 18}px)`, easing: 'ease-in' });
    }
    kf.push({ transform: `translate(${p[0]}px, ${p[1]}px)`, easing: 'ease-out' });
  });
  place(g, ...dest);
  if (g.animate && kf.length > 1) {
    g.animate(kf, {
      duration: (frames.length - 1) * 300, delay, fill: 'backwards',
    });
  }
}

function renderBoard() {
  const wrap = $('#board');
  const v = S.view;
  if (S.screen !== 'game' || !v) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const busy = v.phase === 'vote' || v.phase === 'fix';
  const open = !busy || S.boardOpen;
  wrap.classList.toggle('closed', !open);

  wrap.querySelector('.legend').innerHTML = [...v.players].sort((a, b) => b.score - a.score)
    .map((p) => `<span class="chip ${p.id === v.me ? 'me' : ''}">${rabbit(p.color, 20)}${esc(p.name)}<b>${p.score}</b></span>`).join('')
    + (busy ? `<button class="chip toggle" data-act="toggle-board">${open ? '收起' : '记分轨'}</button>` : '');

  const cells = Math.max(v.settings.target, ...v.players.map((p) => p.score)) + 1;
  if (board.cells !== cells || !wrap.querySelector('.track svg')) buildBoard(wrap, cells, v.settings.target);

  const layer = wrap.querySelector('.rabbits');
  const byCell = new Map();
  for (const p of v.players) {
    if (!byCell.has(p.score)) byCell.set(p.score, []);
    byCell.get(p.score).push(p);
  }
  const alive = new Set();
  let order = 0;
  for (const [score, group] of byCell) {
    const [cx, cy] = cellXY(score);
    group.forEach((p, i) => {
      const row = Math.floor(i / 4);
      const inRow = Math.min(group.length - row * 4, 4);
      const dest = [cx + ((i % 4) - (inRow - 1) / 2) * 11, cy + 6 - row * 10];
      let g = board.rabbits.get(p.id);
      if (!g || g.dataset.color !== p.color) {
        g?.remove();
        g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.classList.add('piece');
        g.dataset.color = p.color;
        g.innerHTML = `<g transform="translate(-14 -33) scale(.6)">${rabbitShapes(p.color)}</g>`;
        layer.appendChild(g);
        board.rabbits.set(p.id, g);
        g.score = p.score;
        place(g, ...dest);
      } else if (g.score !== p.score) {
        hop(g, g.score, p.score, dest, open ? 250 + order++ * 180 : 0);
        g.score = p.score;
      } else if (g.pos[0] !== dest[0] || g.pos[1] !== dest[1]) {
        hop(g, p.score, p.score, dest, 0);
      }
      alive.add(p.id);
    });
  }
  for (const [id, g] of board.rabbits) {
    if (!alive.has(id)) {
      g.remove();
      board.rabbits.delete(id);
    }
  }

  // "+3" floating over each rabbit the first time a result is shown.
  const res = v.round?.result;
  const key = res && v.phase === 'reveal' ? `${v.room}-${v.round.n}-${v.history.length}` : '';
  if (key && board.lastFloat !== key) {
    board.lastFloat = key;
    const floats = wrap.querySelector('.floats');
    floats.innerHTML = '';
    for (const p of v.players) {
      const gain = res.gains[p.id];
      if (!gain) continue;
      const [x, y] = cellXY(p.score);
      floats.insertAdjacentHTML('beforeend', `<text class="float" x="${x}" y="${y - 34}" text-anchor="middle">+${gain}</text>`);
    }
  }
}

/* ------------------------------------ top bar & sheets ------------------------------------ */

function renderTop() {
  const top = $('#top');
  if (S.screen === 'home') {
    top.innerHTML = '<span class="brand">梦笺</span>';
    return;
  }
  const label = { open: '已连接', connecting: '连接中', lost: '重连中', noroom: '等房主' }[S.conn];
  const inGame = S.screen === 'game';
  top.innerHTML = `<span class="medal small">${esc(S.room || '')}</span><span class="room-label">号房间</span>
    <span class="conn ${S.conn === 'open' ? 'ok' : 'warn'}"><i class="dot ${S.conn === 'open' ? 'on' : 'warn'}"></i>${label}</span>
    <span class="spacer"></span>
    ${inGame ? `<button class="icon-btn" data-act="sheet" data-sheet="history" aria-label="记录">${icon('history')}</button>
    <button class="icon-btn" data-act="sheet" data-sheet="menu" aria-label="菜单">${icon('menu')}</button>` : ''}`;
}

function historyHTML(v) {
  if (!v.history.length) return '<p class="muted">还没有打完的回合。</p>';
  return [...v.history].reverse().map((h) => {
    const name = (id) => esc(h.names[id]?.name || '?');
    const outcome = { none: '无人猜中', all: '全员猜中', some: `${h.correctIds.length} 人猜中` }[h.outcome];
    const rows = Object.keys(h.gains).sort((a, b) => h.gains[b] - h.gains[a]).map((id) => `<span class="chip">${rabbit(h.names[id]?.color, 18)}${name(id)} +${h.gains[id]}<i>→${h.scores[id] ?? ''}</i></span>`).join('');
    const votes = Object.entries(h.votes).map(([id, n]) => `${name(id)}→${n}`).join('　');
    return `<article class="hist"><header><span class="ribbon-tag">第 ${h.n} 轮</span> 说书人 ${name(h.storyteller)} · 答案 ${h.answer} 号 · ${outcome}</header>
      <div class="chips">${rows}</div><p class="muted small-print">投票：${votes}</p></article>`;
  }).join('');
}

const RULES = `<ul class="rules">
  <li>有人猜中、但没有全猜中：说书人和猜中的人各 <b>+3</b>。</li>
  <li>没人猜中或全都猜中：说书人 <b>0</b>，其他人各 <b>+2</b>。</li>
  <li>你的牌每骗到一票 <b>+1</b>（说书人除外）。</li>
  <li>不能投自己的牌；3 人局每人出 2 张。</li>
</ul>`;

function renderSheet() {
  const el = $('#sheet');
  const v = S.view;
  if (!S.sheet || S.screen !== 'game' || !v) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  const host = amHost();
  const title = { history: '每轮记录', menu: '菜单' }[S.sheet];
  const body = S.sheet === 'history' ? historyHTML(v) : `
    ${host && v.phase === 'reveal' ? '<button class="btn" data-act="undo">撤销本轮，重新投票</button>' : ''}
    ${host && v.phase !== 'lobby' && v.phase !== 'end' ? '<button class="btn" data-act="end">结束本局，看排名</button>' : ''}
    <button class="btn danger" data-act="leave">${host ? '关闭房间' : '离开房间'}</button>
    <p class="muted small-print">${host ? '你的手机是这局的主机，请保持这个页面开着。刷新后会自动恢复。' : '离开后可以再点房间号回来，分数还在。'}</p>
    <h3 class="rules-title">计分规则</h3>${RULES}`;
  el.hidden = false;
  el.innerHTML = `<div class="backdrop" data-act="close-sheet"></div>
    <div class="sheet-body panel"><div class="grip"></div><header><h3>${title}</h3><button class="icon-btn" data-act="close-sheet" aria-label="关闭">✕</button></header>
    <div class="sheet-content">${body}</div></div>`;
}

/* ------------------------------------ render ------------------------------------ */

function render() {
  // Keep whatever the user is typing when a state update redraws the screen.
  const active = document.activeElement;
  const keep = active && active.id && active.tagName === 'INPUT'
    ? { id: active.id, value: active.value, start: active.selectionStart } : null;
  document.body.dataset.screen = S.screen;
  renderTop();
  const out = {
    home: homeHTML, connecting: connectingHTML, choose: chooseHTML, game: gameHTML,
  }[S.screen]();
  $('#main').innerHTML = out.html;
  const dock = $('#dock');
  dock.innerHTML = out.dock || '';
  dock.hidden = !out.dock;
  document.body.classList.toggle('has-dock', !!out.dock);
  renderBoard();
  renderSheet();
  if (keep) {
    const el = document.getElementById(keep.id);
    if (el) {
      el.value = keep.value;
      el.focus();
      try { el.setSelectionRange(keep.start, keep.start); } catch { /* not a text input */ }
    }
  }
}

/* ------------------------------------ events ------------------------------------ */

function toggle(list, n, max) {
  if (max === 1) return [n];
  if (list.includes(n)) return list.filter((x) => x !== n);
  return [...list, n].slice(-max);
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  keepAwake();
  if (!el || el.disabled) return;
  const a = el.dataset.act;
  const n = Number(el.dataset.n);
  const v = S.view;
  const r = v?.round;
  switch (a) {
    case 'modal-yes': return modalDone?.(true);
    case 'modal-no': return modalDone?.(false);
    case 'create': return createRoom();
    case 'join': return joinRoomNo(el.dataset.room);
    case 'resume': {
      const sess = store.get(K.session);
      const saved = store.get(K.host);
      if (sess?.role === 'host' && saved?.state?.room === sess.room) return beginHost(saved.state, false);
      return beginClient(sess.room);
    }
    case 'color':
      tick();
      if (S.screen === 'game') return act({ type: 'profile', color: el.dataset.color });
      S.profile.color = el.dataset.color;
      S.profile.name = $('#nameInput')?.value.trim() ?? S.profile.name;
      store.set(K.profile, S.profile);
      return render();
    case 'claim': return C?.send({ t: 'claim', pid: devicePid, playerId: el.dataset.id });
    case 'join-new': return C?.send({ t: 'join-new', pid: devicePid, ...S.profile });
    case 'leave':
      S.sheet = null;
      return leave(false);
    case 'sheet':
      S.sheet = el.dataset.sheet;
      return renderSheet();
    case 'close-sheet':
      S.sheet = null;
      return renderSheet();
    case 'toggle-board':
      S.boardOpen = !S.boardOpen;
      return renderBoard();
    case 'move': return act({ type: 'move', id: el.dataset.id, dir: Number(el.dataset.dir) });
    case 'remove': {
      const p = P(el.dataset.id);
      if (await ask(`把 ${p?.name} 移出房间？`, '移出', true)) act({ type: 'remove', id: el.dataset.id });
      return undefined;
    }
    case 'target': return act({ type: 'target', target: v.settings.target + Number(el.dataset.delta) });
    case 'start': return act({ type: 'start' });
    case 'ready': return act({ type: 'ready' });
    case 'pick-answer':
      tick();
      S.ui.answer = n;
      return render();
    case 'pick-own':
      tick();
      S.ui.own = toggle(S.ui.own, n, r.perPlayer);
      if (S.ui.own.includes(S.ui.vote)) S.ui.vote = null;
      if (S.ui.own.length === r.perPlayer && v.phase === 'vote') S.ui.editOwn = false;
      return render();
    case 'edit-own':
      S.ui.editOwn = true;
      return render();
    case 'pick-vote':
      tick();
      S.ui.vote = n;
      return render();
    case 'edit':
      S.ui.editing = true;
      return render();
    case 'submit':
      S.ui.editing = false;
      return act(r.storyteller === v.me
        ? { type: 'submit', answer: S.ui.answer }
        : { type: 'submit', own: S.ui.own, vote: S.ui.vote });
    case 'fix':
      return act(r.storyteller === v.me ? { type: 'fix', answer: S.ui.answer } : { type: 'fix', own: S.ui.own });
    case 'next': return act({ type: 'next' });
    case 'undo':
      S.sheet = null;
      renderSheet();
      if (await ask('撤销本轮的得分，让大家重新提交？', '撤销')) act({ type: 'undo' });
      return undefined;
    case 'end':
      S.sheet = null;
      renderSheet();
      if (await ask('现在结束这一局，按当前分数排名？', '结束')) act({ type: 'end' });
      return undefined;
    case 'restart': return act({ type: 'restart' });
    default: return undefined;
  }
});

document.addEventListener('change', (e) => {
  if (e.target.dataset.change === 'rename') act({ type: 'profile', name: e.target.value });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modalDone) modalDone(false);
  if (e.key === 'Enter' && e.target.id === 'lobbyName') e.target.blur();
  if (e.key === 'Enter' && e.target.id === 'nameInput') e.target.blur();
});

/* ------------------------------------ boot ------------------------------------ */

function boot() {
  installDefs();
  const urlRoom = params.get('room') || '';
  const sess = store.get(K.session);
  if (sess?.role === 'host' && validRoom(sess.room) && (!urlRoom || urlRoom === sess.room)) {
    const saved = store.get(K.host);
    if (saved?.state?.room === sess.room) return beginHost(saved.state, false);
  }
  if (sess?.role === 'client' && validRoom(sess.room) && (!urlRoom || urlRoom === sess.room)) return beginClient(sess.room);
  S.screen = 'home';
  S.prefill = validRoom(urlRoom) ? urlRoom : '';
  render();
  return undefined;
}

boot();
