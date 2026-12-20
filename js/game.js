// Host-side game engine. The host phone keeps the full state; every other phone
// only ever receives viewFor(state, itsPlayerId), which hides secret votes until the reveal.

import {
  tableSize, cardsPerPlayer, checkSubmission, findConflicts, scoreRound, winners,
} from './scoring.js';

export const COLORS = [
  { key: 'crimson', name: '绯红', hex: '#b3262e' },
  { key: 'amber', name: '琥珀', hex: '#d9861c' },
  { key: 'gold', name: '金黄', hex: '#e2c044' },
  { key: 'moss', name: '苔绿', hex: '#5b8a3a' },
  { key: 'teal', name: '青碧', hex: '#1f8a83' },
  { key: 'azure', name: '湛蓝', hex: '#2f6db5' },
  { key: 'indigo', name: '靛紫', hex: '#5a3f9e' },
  { key: 'rose', name: '蔷薇', hex: '#d3608f' },
  { key: 'ivory', name: '象牙', hex: '#efe6d2' },
  { key: 'ebony', name: '乌木', hex: '#2b2622' },
  { key: 'walnut', name: '胡桃', hex: '#7a4e2d' },
  { key: 'slate', name: '石灰', hex: '#8a9099' },
];

export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 12;

export function newGame(room, hostPid) {
  return {
    v: 1,
    room,
    hostPid,
    phase: 'lobby',
    settings: { target: 30 },
    players: [],
    seat: 0,
    round: null,
    history: [],
  };
}

const player = (s, id) => s.players.find((p) => p.id === id);
export const hostPlayerId = (s) => s.players.find((p) => p.pid === s.hostPid)?.id;

function freeColor(s, wanted, selfId) {
  const taken = new Set(s.players.filter((p) => p.id !== selfId).map((p) => p.color));
  if (wanted && COLORS.some((c) => c.key === wanted) && !taken.has(wanted)) return wanted;
  return COLORS.find((c) => !taken.has(c.key))?.key;
}

function cleanName(name) {
  return String(name || '').trim().slice(0, 12) || '玩家';
}

function newRound(s) {
  const n = s.players.length;
  return {
    n: s.history.length + 1,
    storyteller: s.players[s.seat % n].id,
    ids: s.players.map((p) => p.id),
    total: tableSize(n),
    perPlayer: cardsPerPlayer(n),
    subs: {},
    needFix: [],
    conflicts: [],
    result: null,
  };
}

/** Adds a player, or updates name/color if the device already has one. Returns { id } or { error }. */
export function join(s, { pid, name, color }) {
  const existing = s.players.find((p) => p.pid === pid);
  if (existing) {
    if (s.phase === 'lobby') {
      existing.name = cleanName(name);
      existing.color = freeColor(s, color, existing.id);
    }
    return { id: existing.id };
  }
  if (s.phase !== 'lobby' && s.phase !== 'clue') {
    return { error: '本轮正在进行，请等下一轮开始时再加入' };
  }
  if (s.players.length >= MAX_PLAYERS) return { error: `最多 ${MAX_PLAYERS} 人` };
  const id = 'p' + Math.random().toString(36).slice(2, 8);
  s.players.push({ id, pid, name: cleanName(name), color: freeColor(s, color, id), score: 0 });
  if (s.phase === 'clue') s.round = { ...newRound(s), n: s.round.n, storyteller: s.round.storyteller };
  return { id };
}

/** Lets a new device take over a player whose phone is gone. */
export function claim(s, { pid, playerId }) {
  const p = player(s, playerId);
  if (!p) return { error: '找不到这个玩家' };
  if (p.pid === s.hostPid) return { error: '不能接管房主' };
  p.pid = pid;
  return { id: p.id };
}

/**
 * Applies one action from a player. Mutates s. Returns null or an error string.
 * isHost: the action comes from the host's own player.
 */
export function apply(s, actorId, a, isHost = actorId === hostPlayerId(s)) {
  const me = player(s, actorId);
  if (!me) return '你不在这个房间里';
  const r = s.round;
  const hostOnly = () => (isHost ? null : '只有房主可以这样做');

  switch (a.type) {
    case 'profile': {
      if (s.phase !== 'lobby') return '游戏开始后不能修改';
      if (a.name !== undefined) me.name = cleanName(a.name);
      if (a.color) {
        const c = freeColor(s, a.color, me.id);
        if (c !== a.color) return '这个颜色已经有人用了';
        me.color = c;
      }
      return null;
    }
    case 'target': {
      if (hostOnly()) return hostOnly();
      const t = Math.round(Number(a.target));
      if (!(t >= 5 && t <= 99)) return '目标分数在 5–99 之间';
      s.settings.target = t;
      return null;
    }
    case 'move': {
      if (hostOnly()) return hostOnly();
      if (s.phase !== 'lobby') return '游戏开始后不能调整座位';
      const i = s.players.findIndex((p) => p.id === a.id);
      const j = i + (a.dir < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= s.players.length) return null;
      [s.players[i], s.players[j]] = [s.players[j], s.players[i]];
      return null;
    }
    case 'remove': {
      if (hostOnly()) return hostOnly();
      const i = s.players.findIndex((p) => p.id === a.id);
      if (i < 0) return null;
      if (s.players[i].pid === s.hostPid) return '不能移除房主';
      if (s.phase !== 'lobby' && s.phase !== 'clue') return '只能在大厅或一轮开始前移除玩家';
      if (s.phase === 'clue' && s.players.length <= MIN_PLAYERS) return `至少要 ${MIN_PLAYERS} 人`;
      const wasStoryteller = r && r.storyteller === a.id;
      s.players.splice(i, 1);
      if (s.phase === 'clue') {
        if (i < s.seat % (s.players.length + 1)) s.seat -= 1;
        s.seat = ((s.seat % s.players.length) + s.players.length) % s.players.length;
        const keep = wasStoryteller ? s.players[s.seat].id : r.storyteller;
        s.round = { ...newRound(s), n: r.n, storyteller: keep };
      }
      return null;
    }
    case 'start': {
      if (hostOnly()) return hostOnly();
      if (s.phase !== 'lobby') return null;
      if (s.players.length < MIN_PLAYERS) return `至少要 ${MIN_PLAYERS} 人才能开始`;
      s.seat = 0;
      s.round = newRound(s);
      s.phase = 'clue';
      return null;
    }
    case 'ready': {
      if (s.phase !== 'clue') return null;
      if (actorId !== r.storyteller && !isHost) return '等说书人摆好牌';
      s.round = { ...newRound(s), n: r.n, storyteller: r.storyteller };
      s.phase = 'vote';
      return null;
    }
    case 'submit': {
      if (s.phase !== 'vote') return '现在不是投票时间';
      if (!r.ids.includes(actorId)) return '你没有参加这一轮';
      const isSt = actorId === r.storyteller;
      const sub = isSt
        ? { answer: Number(a.answer) }
        : { own: (a.own || []).map(Number), vote: Number(a.vote) };
      const err = checkSubmission(sub, { isStoryteller: isSt, total: r.total, perPlayer: r.perPlayer });
      if (err) return err;
      r.subs[actorId] = sub;
      if (r.ids.every((id) => r.subs[id])) resolve(s);
      return null;
    }
    case 'fix': {
      if (s.phase !== 'fix') return null;
      if (!r.needFix.includes(actorId)) return null;
      const isSt = actorId === r.storyteller;
      const old = r.subs[actorId];
      const sub = isSt ? { answer: Number(a.answer) } : { own: (a.own || []).map(Number), vote: old.vote };
      const err = checkSubmission(sub, { isStoryteller: isSt, total: r.total, perPlayer: r.perPlayer });
      if (err) return err;
      r.subs[actorId] = sub;
      r.needFix = r.needFix.filter((id) => id !== actorId);
      if (r.needFix.length === 0) resolve(s);
      return null;
    }
    case 'undo': {
      if (hostOnly()) return hostOnly();
      if (s.phase !== 'reveal') return null;
      const last = s.history.pop();
      for (const p of s.players) p.score -= last.gains[p.id] || 0;
      s.round = { ...newRound(s), n: r.n, storyteller: r.storyteller };
      s.phase = 'vote';
      return null;
    }
    case 'next': {
      if (s.phase !== 'reveal') return null;
      if (actorId !== r.storyteller && !isHost) return '等说书人或房主进入下一轮';
      if (winners(s.players, s.settings.target).length) {
        s.phase = 'end';
        return null;
      }
      s.seat = (s.players.findIndex((p) => p.id === r.storyteller) + 1) % s.players.length;
      s.round = newRound(s);
      s.phase = 'clue';
      return null;
    }
    case 'end': {
      if (hostOnly()) return hostOnly();
      if (s.phase === 'lobby') return null;
      s.phase = 'end';
      return null;
    }
    case 'restart': {
      if (hostOnly()) return hostOnly();
      for (const p of s.players) p.score = 0;
      s.history = [];
      s.round = null;
      s.seat = 0;
      s.phase = 'lobby';
      return null;
    }
    default:
      return '未知操作';
  }
}

/** All submissions are in: either ask about clashing card numbers or score the round. */
function resolve(s) {
  const r = s.round;
  const claims = {};
  for (const id of r.ids) {
    const sub = r.subs[id];
    claims[id] = id === r.storyteller ? [sub.answer] : sub.own;
  }
  const conflicts = findConflicts(claims);
  if (conflicts.length) {
    r.conflicts = conflicts;
    r.needFix = [...new Set(conflicts.flatMap((c) => c.ids))];
    s.phase = 'fix';
    return;
  }
  const owners = {};
  for (const [id, nums] of Object.entries(claims)) for (const n of nums) owners[n] = id;
  const votes = {};
  for (const id of r.ids) if (id !== r.storyteller) votes[id] = r.subs[id].vote;
  const answer = r.subs[r.storyteller].answer;
  const scored = scoreRound({ playerIds: r.ids, storyteller: r.storyteller, answer, owners, votes });
  for (const p of s.players) p.score += scored.gains[p.id] || 0;
  r.result = { answer, owners, votes, ...scored };
  r.conflicts = [];
  s.history.push({
    n: r.n,
    storyteller: r.storyteller,
    total: r.total,
    names: Object.fromEntries(s.players.map((p) => [p.id, { name: p.name, color: p.color }])),
    scores: Object.fromEntries(s.players.map((p) => [p.id, p.score])),
    ...r.result,
  });
  s.phase = 'reveal';
}

/** What one player is allowed to see. */
export function viewFor(s, playerId, online = {}) {
  const r = s.round;
  const showResult = s.phase === 'reveal' || s.phase === 'end';
  return {
    room: s.room,
    phase: s.phase,
    settings: s.settings,
    me: playerId,
    hostId: hostPlayerId(s),
    players: s.players.map(({ id, name, color, score }) => ({
      id, name, color, score, online: !!online[id],
    })),
    round: r && {
      n: r.n,
      storyteller: r.storyteller,
      ids: r.ids,
      total: r.total,
      perPlayer: r.perPlayer,
      submitted: Object.keys(r.subs),
      mine: r.subs[playerId] || null,
      needFix: r.needFix,
      conflicts: s.phase === 'fix' ? r.conflicts : [],
      result: showResult ? r.result : null,
    },
    history: s.history,
    winners: s.phase === 'end' || s.phase === 'reveal' ? winners(s.players, s.settings.target) : [],
  };
}
