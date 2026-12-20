import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  tableSize, cardsPerPlayer, checkSubmission, findConflicts, scoreRound, winners,
} from '../js/scoring.js';

const ids = ['s', 'a', 'b', 'c'];
// Card numbers: s=1, a=2, b=3, c=4
const owners = { 1: 's', 2: 'a', 3: 'b', 4: 'c' };

test('table size follows player count', () => {
  assert.equal(tableSize(3), 5);
  assert.equal(cardsPerPlayer(3), 2);
  assert.equal(tableSize(4), 4);
  assert.equal(tableSize(8), 8);
});

test('some found it: storyteller and finders get 3, bluffers get vote bonus', () => {
  const r = scoreRound({ playerIds: ids, storyteller: 's', answer: 1, owners, votes: { a: 1, b: 2, c: 2 } });
  assert.deepEqual(r.gains, { s: 3, a: 3 + 2, b: 0, c: 0 });
  assert.equal(r.outcome, 'some');
  assert.deepEqual(r.correctIds, ['a']);
});

test('nobody found it: storyteller 0, others 2 plus bonus', () => {
  const r = scoreRound({ playerIds: ids, storyteller: 's', answer: 1, owners, votes: { a: 3, b: 4, c: 3 } });
  assert.deepEqual(r.gains, { s: 0, a: 2, b: 2 + 2, c: 2 + 1 });
  assert.equal(r.outcome, 'none');
});

test('everybody found it: storyteller 0, others 2, no bonus possible', () => {
  const r = scoreRound({ playerIds: ids, storyteller: 's', answer: 1, owners, votes: { a: 1, b: 1, c: 1 } });
  assert.deepEqual(r.gains, { s: 0, a: 2, b: 2, c: 2 });
  assert.equal(r.outcome, 'all');
});

test('three players: two cards each, bonus counted across both cards', () => {
  const o = { 1: 'a', 2: 's', 3: 'a', 4: 'b', 5: 'b' };
  const r = scoreRound({ playerIds: ['s', 'a', 'b'], storyteller: 's', answer: 2, owners: o, votes: { a: 2, b: 3 } });
  assert.deepEqual(r.gains, { s: 3, a: 3 + 1, b: 0 });
});

test('submission checks', () => {
  const ctx = { isStoryteller: false, total: 4, perPlayer: 1 };
  assert.equal(checkSubmission({ own: [2], vote: 3 }, ctx), null);
  assert.match(checkSubmission({ own: [2], vote: 2 }, ctx), /自己/);
  assert.match(checkSubmission({ own: [5], vote: 3 }, ctx), /牌号/);
  assert.match(checkSubmission({ own: [2] }, ctx), /投/);
  assert.equal(checkSubmission({ answer: 4 }, { ...ctx, isStoryteller: true }), null);
  assert.match(checkSubmission({ answer: 0 }, { ...ctx, isStoryteller: true }), /牌号/);
  const three = { isStoryteller: false, total: 5, perPlayer: 2 };
  assert.match(checkSubmission({ own: [2, 2], vote: 3 }, three), /重复/);
  assert.equal(checkSubmission({ own: [2, 4], vote: 3 }, three), null);
});

test('conflicts are reported per card number', () => {
  assert.deepEqual(findConflicts({ s: [1], a: [2], b: [3] }), []);
  assert.deepEqual(findConflicts({ s: [1], a: [1], b: [3], c: [3] }), [
    { num: 1, ids: ['s', 'a'] }, { num: 3, ids: ['b', 'c'] },
  ]);
});

test('winners only once the target is reached, ties shared', () => {
  const ps = [{ id: 'a', score: 29 }, { id: 'b', score: 12 }];
  assert.deepEqual(winners(ps, 30), []);
  assert.deepEqual(winners([{ id: 'a', score: 31 }, { id: 'b', score: 31 }, { id: 'c', score: 30 }], 30), ['a', 'b']);
});
