import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newGame, join, apply, viewFor, claim } from '../js/game.js';

function setup(n = 4) {
  const s = newGame('ABCD', 'dev0');
  const ids = [];
  for (let i = 0; i < n; i++) ids.push(join(s, { pid: 'dev' + i, name: 'P' + i, color: 'crimson' }).id);
  return { s, ids };
}

test('colors stay unique and start needs 3 players', () => {
  const { s, ids } = setup(2);
  assert.notEqual(s.players[0].color, s.players[1].color);
  assert.match(apply(s, ids[0], { type: 'start' }), /至少/);
  join(s, { pid: 'dev9', name: 'X' });
  assert.equal(apply(s, ids[0], { type: 'start' }), null);
  assert.equal(s.phase, 'clue');
});

test('only host starts; full round with hidden votes then reveal', () => {
  const { s, ids } = setup(4);
  const [h, a, b, c] = ids;
  assert.match(apply(s, a, { type: 'start' }), /房主/);
  apply(s, h, { type: 'start' });
  assert.equal(s.round.storyteller, h);
  assert.match(apply(s, a, { type: 'ready' }), /说书人/);
  apply(s, h, { type: 'ready' });
  assert.equal(s.phase, 'vote');

  assert.equal(apply(s, h, { type: 'submit', answer: 1 }), null);
  assert.equal(apply(s, a, { type: 'submit', own: [2], vote: 1 }), null);
  assert.equal(apply(s, b, { type: 'submit', own: [3], vote: 2 }), null);

  const v = viewFor(s, a);
  assert.deepEqual(v.round.mine, { own: [2], vote: 1 });
  assert.equal(v.round.result, null);
  assert.ok(!JSON.stringify(v).includes('"answer"'), 'answer must stay hidden');

  apply(s, c, { type: 'submit', own: [4], vote: 2 });
  assert.equal(s.phase, 'reveal');
  const scores = Object.fromEntries(s.players.map((p) => [p.id, p.score]));
  assert.deepEqual(scores, { [h]: 3, [a]: 3 + 2, [b]: 0, [c]: 0 });
  assert.equal(viewFor(s, b).round.result.answer, 1);

  apply(s, a, { type: 'next' }); // not storyteller, not host
  assert.equal(s.phase, 'reveal');
  apply(s, h, { type: 'next' });
  assert.equal(s.phase, 'clue');
  assert.equal(s.round.storyteller, a);
  assert.equal(s.round.n, 2);
});

test('card number clash asks the claimants to fix, votes stay', () => {
  const { s, ids } = setup(4);
  const [h, a, b, c] = ids;
  apply(s, h, { type: 'start' });
  apply(s, h, { type: 'ready' });
  apply(s, h, { type: 'submit', answer: 1 });
  apply(s, a, { type: 'submit', own: [3], vote: 1 });
  apply(s, b, { type: 'submit', own: [3], vote: 1 });
  apply(s, c, { type: 'submit', own: [4], vote: 3 });
  assert.equal(s.phase, 'fix');
  assert.deepEqual(s.round.needFix.sort(), [a, b].sort());
  assert.equal(apply(s, a, { type: 'fix', own: [2] }), null);
  assert.equal(s.phase, 'fix');
  apply(s, b, { type: 'fix', own: [3] });
  assert.equal(s.phase, 'reveal');
  assert.equal(s.round.result.votes[a], 1);
});

test('undo puts scores back and reopens voting', () => {
  const { s, ids } = setup(3);
  const [h, a, b] = ids;
  apply(s, h, { type: 'start' });
  apply(s, h, { type: 'ready' });
  assert.equal(s.round.total, 5);
  apply(s, h, { type: 'submit', answer: 5 });
  apply(s, a, { type: 'submit', own: [1, 2], vote: 5 });
  apply(s, b, { type: 'submit', own: [3, 4], vote: 1 });
  assert.equal(s.phase, 'reveal');
  assert.ok(s.players.some((p) => p.score > 0));
  apply(s, h, { type: 'undo' });
  assert.equal(s.phase, 'vote');
  assert.ok(s.players.every((p) => p.score === 0));
  assert.equal(s.history.length, 0);
});

test('reaching the target ends the game on next', () => {
  const { s, ids } = setup(4);
  const [h, a, b, c] = ids;
  s.settings.target = 5;
  apply(s, h, { type: 'start' });
  apply(s, h, { type: 'ready' });
  apply(s, h, { type: 'submit', answer: 1 });
  apply(s, a, { type: 'submit', own: [2], vote: 1 });
  apply(s, b, { type: 'submit', own: [3], vote: 2 });
  apply(s, c, { type: 'submit', own: [4], vote: 2 });
  assert.deepEqual(viewFor(s, h).winners, [a]);
  apply(s, h, { type: 'next' });
  assert.equal(s.phase, 'end');
});

test('late join only before voting; a new phone can take over a player', () => {
  const { s, ids } = setup(3);
  const [h, a] = ids;
  apply(s, h, { type: 'start' });
  const late = join(s, { pid: 'late', name: 'L' });
  assert.ok(late.id);
  assert.equal(s.round.total, 4);
  apply(s, h, { type: 'ready' });
  assert.match(join(s, { pid: 'later', name: 'Z' }).error, /下一轮/);
  assert.equal(claim(s, { pid: 'newphone', playerId: a }).id, a);
  assert.equal(join(s, { pid: 'newphone' }).id, a);
});

test('removing the storyteller before voting hands the turn on', () => {
  const { s, ids } = setup(4);
  const [h, a, b] = ids;
  apply(s, h, { type: 'start' });
  apply(s, h, { type: 'next' }); // ignored outside reveal
  s.seat = 1;
  s.round.storyteller = a;
  assert.equal(apply(s, h, { type: 'remove', id: a }), null);
  assert.equal(s.round.storyteller, b);
  assert.equal(s.round.total, 5); // 3 players: two cards each
});
