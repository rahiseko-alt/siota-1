/**
 * admin-breed-candidates.test.mjs — 手で打って登録した犬種が、次から候補に出ること（`N-58`）
 *
 * マスター指示 2026-11-30「直す」。候補は決まった22種類だけで、手で打った犬種は
 * 次に打っても出なかった。見るのは「登録済みの犬種が候補に入る」「重ならない」
 * 「決まった22種類の並びは変わらない」の3つ。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { BREED_CANDIDATES, breedCandidates } from '../backend/js/supabase-admin.js';

const pet = (breed) => ({ id: 'p', name: 'ポンチ', ownerName: '', ownerId: 'o', breed });

test('手で打って登録した犬種が、決まった候補のあとに出る', () => {
  const list = breedCandidates([pet('ミックス（チワワ×トイ・プードル）')]);
  assert.deepEqual(list.slice(0, BREED_CANDIDATES.length), BREED_CANDIDATES);
  assert.equal(list[BREED_CANDIDATES.length], 'ミックス（チワワ×トイ・プードル）');
  assert.equal(list.length, BREED_CANDIDATES.length + 1);
});

test('決まった候補にある犬種・同じ犬種・空は重ねない', () => {
  const list = breedCandidates([
    pet('トイ・プードル'), pet('豆柴'), pet(' 豆柴 '), pet(''), pet(null), {},
  ]);
  assert.equal(list.filter((breed) => breed === 'トイ・プードル').length, 1);
  assert.equal(list.filter((breed) => breed === '豆柴').length, 1);
  assert.equal(list.length, BREED_CANDIDATES.length + 1);
});

test('犬がいなければ、決まった候補だけ', () => {
  assert.deepEqual(breedCandidates(), BREED_CANDIDATES);
  assert.deepEqual(breedCandidates([]), BREED_CANDIDATES);
});
