// Pure game logic: card counts, submission checks and round scoring.
// No DOM or network here, so it can be tested with plain Node.

/** Cards each non-storyteller puts down: 2 with three players (official 3-player rule), else 1. */
export function cardsPerPlayer(playerCount) {
  return playerCount === 3 ? 2 : 1;
}

/** Total face-up cards in a round. */
export function tableSize(playerCount) {
  return 1 + (playerCount - 1) * cardsPerPlayer(playerCount);
}

/**
 * Checks one player's submission. Returns an error string (Chinese, shown to the player) or null.
 * Storyteller: { answer }. Voter: { own: [numbers], vote }.
 */
export function checkSubmission(sub, { isStoryteller, total, perPlayer }) {
  const inRange = (n) => Number.isInteger(n) && n >= 1 && n <= total;
  if (isStoryteller) {
    return inRange(sub?.answer) ? null : '请选择你的牌号';
  }
  const own = sub?.own;
  if (!Array.isArray(own) || own.length !== perPlayer || !own.every(inRange)) {
    return perPlayer === 1 ? '请选择你自己的牌号' : `请选择你自己的 ${perPlayer} 张牌号`;
  }
  if (new Set(own).size !== own.length) return '自己的牌号不能重复';
  if (!inRange(sub.vote)) return '请选择你要投的牌号';
  if (own.includes(sub.vote)) return '不能投给自己的牌';
  return null;
}

/**
 * Finds card numbers claimed by more than one player.
 * claims: { playerId: [numbers] } (storyteller's entry is [answer]).
 * Returns [{ num, ids }] sorted by num.
 */
export function findConflicts(claims) {
  const byNum = new Map();
  for (const [id, nums] of Object.entries(claims)) {
    for (const n of nums) {
      if (!byNum.has(n)) byNum.set(n, []);
      byNum.get(n).push(id);
    }
  }
  return [...byNum.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([num, ids]) => ({ num, ids }))
    .sort((a, b) => a.num - b.num);
}

/**
 * Scores one round with the standard rules.
 *  - Nobody or everybody finds the storyteller's card: storyteller 0, every other player 2.
 *  - Otherwise: storyteller 3, and each player who found it 3.
 *  - Every non-storyteller also gets 1 point per vote on one of their own cards.
 *
 * playerIds: everyone in the round. owners: { cardNumber: playerId }. votes: { voterId: cardNumber }.
 * Returns { gains: {id: points}, lines: {id: [{pts, why}]}, correctIds, outcome }.
 */
export function scoreRound({ playerIds, storyteller, answer, owners, votes }) {
  const voters = playerIds.filter((id) => id !== storyteller);
  const correctIds = voters.filter((id) => votes[id] === answer);
  const gains = Object.fromEntries(playerIds.map((id) => [id, 0]));
  const lines = Object.fromEntries(playerIds.map((id) => [id, []]));
  const add = (id, pts, why) => {
    gains[id] += pts;
    lines[id].push({ pts, why });
  };

  let outcome;
  if (correctIds.length === 0 || correctIds.length === voters.length) {
    outcome = correctIds.length === 0 ? 'none' : 'all';
    const why = outcome === 'none' ? '没有人猜中说书人的牌' : '所有人都猜中了说书人的牌';
    add(storyteller, 0, why);
    for (const id of voters) add(id, 2, why);
  } else {
    outcome = 'some';
    add(storyteller, 3, `${correctIds.length} 人猜中你的牌`);
    for (const id of correctIds) add(id, 3, '猜中说书人的牌');
  }

  const received = {};
  for (const voter of voters) {
    const owner = owners[votes[voter]];
    if (owner && owner !== storyteller && owner !== voter) {
      received[owner] = (received[owner] || 0) + 1;
    }
  }
  for (const [id, n] of Object.entries(received)) add(id, n, `你的牌骗到 ${n} 票`);

  return { gains, lines, correctIds, outcome };
}

/** Ids of the leading players once someone has reached the target, else []. */
export function winners(players, target) {
  const top = Math.max(...players.map((p) => p.score));
  if (top < target) return [];
  return players.filter((p) => p.score === top).map((p) => p.id);
}
