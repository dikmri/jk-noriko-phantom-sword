import { describe, expect, test } from 'bun:test';
import { ITEM_MAP, WEAPONS } from '../src/game/defs';
import { adOf, baseStats, computeStats, speedFactor, weaponHit, weaponTrain } from '../src/game/rules';

const SHOP0 = { hp: 0, power: 0, speed: 0, xp: 0, reroll: 0, magnet: 0, revive: 0 };
const stick = WEAPONS[0];

describe('棒のダメージは AD × 100%', () => {
  test('基準の速さで振れば、棒のダメージは AD と同じ（会心なし・威力 1）', () => {
    expect(weaponHit(stick, baseStats(), stick.refSpeed, 1, 1, 57).damage).toBeCloseTo(57);
  });
  test('振りの速さの倍率と、威力（筋トレなど）はそのまま掛かる', () => {
    const s = { ...baseStats(), power: 1.5 };
    const v = stick.refSpeed * 2;
    expect(weaponHit(stick, s, v, 1, 1, 50).damage).toBeCloseTo(50 * 1.5 * speedFactor(v, stick.refSpeed));
  });
  test('初期 AD は武器の威力そのまま（木の棒なら 10）', () => {
    expect(adOf(stick.damage * weaponTrain(0).dmg, baseStats())).toBe(10);
  });
  test('AD =（武器の AD + 強化とアイテムの AD）× AD の倍率', () => {
    expect(adOf(24, { ...baseStats(), ad: 16, adMul: 1.25 })).toBeCloseTo(50);
  });
  test('「棒、育つ」で増えた分も AD に入り、棒のダメージになる', () => {
    const ad = adOf(stick.damage + 30, baseStats());
    expect(weaponHit(stick, baseStats(), stick.refSpeed, 1, 1, ad).damage).toBeCloseTo(40);
  });
});

describe('棒の攻撃だけの倍率は無くし、AD の倍率にする', () => {
  test('能力値に「棒の攻撃の倍率」は無い', () => {
    expect('weaponMul' in baseStats()).toBe(false);
  });
  test('ボクシンググローブは AD を割合で増やす', () => {
    expect(computeStats([], SHOP0, ['glove']).adMul).toBeCloseTo(1 + ITEM_MAP.glove.stats!.adMul!);
  });
  test('部活の朝練は、1 レベルごとに AD +8%', () => {
    expect(computeStats([{ id: 'asaren', level: 2 }], SHOP0).adMul).toBeCloseTo(1.16);
  });
});
