import { describe, expect, test } from 'bun:test';
import { SPEED, speedBossReady, speedProgressCap } from '../src/game/defs';

const base = { clock: 300, at: 270, alive: 0, count: 1, sinceSpawn: 999, sinceKill: 999 };

describe('スピードアタック: 次のボスを出してよいか', () => {
  test('進行の時計が次の時刻に届いていなければ出さない', () => {
    expect(speedBossReady({ ...base, clock: 269 })).toBe(false);
  });
  test('最初のボスは、時計が届いたらすぐ出す', () => {
    expect(speedBossReady({ ...base, clock: 150, at: 150, sinceSpawn: Infinity, sinceKill: Infinity })).toBe(true);
  });
  test('ボスを倒したら、少し間を置いてから次のボスを出す', () => {
    expect(speedBossReady({ ...base, sinceKill: 0 })).toBe(false);
    expect(speedBossReady({ ...base, sinceKill: SPEED.breather - 0.01 })).toBe(false);
    expect(speedBossReady({ ...base, sinceKill: SPEED.breather })).toBe(true);
  });
  test('ボスが生きている間は、次のボスを出さない', () => {
    expect(speedBossReady({ ...base, alive: 1, sinceSpawn: 10 })).toBe(false);
  });
  test('ボス戦が長引いたら、生きていても次のボスを出す', () => {
    expect(speedBossReady({ ...base, alive: 1, sinceSpawn: SPEED.overdue - 0.01 })).toBe(false);
    expect(speedBossReady({ ...base, alive: 1, sinceSpawn: SPEED.overdue })).toBe(true);
  });
  test('同時に生きているボスは 3 体まで', () => {
    expect(speedBossReady({ ...base, alive: 2, count: 1, sinceSpawn: 999 })).toBe(true);
    expect(speedBossReady({ ...base, alive: 3, count: 1, sinceSpawn: 999 })).toBe(false);
    expect(speedBossReady({ ...base, alive: 2, count: 2, sinceSpawn: 999 })).toBe(false);
    // 三巨頭（3 体）は、ほかのボスがいなくなるまで待つ
    expect(speedBossReady({ ...base, alive: 1, count: 3, sinceSpawn: 999 })).toBe(false);
    expect(speedBossReady({ ...base, alive: 0, count: 3 })).toBe(true);
  });
});

describe('スピードアタック: 進行の時計の上限', () => {
  const bosses = [{ at: 150 }, { at: 270 }, { at: 600 }];
  test('まだ出ていないボスの時刻の手前で止まる', () => {
    expect(speedProgressCap(100, bosses, 0)).toBe(100);
    expect(speedProgressCap(200, bosses, 0)).toBe(150);
    expect(speedProgressCap(400, bosses, 1)).toBe(270);
  });
  test('ボスが全部出たあとは止めない', () => {
    expect(speedProgressCap(700, bosses, 3)).toBe(700);
  });
});
