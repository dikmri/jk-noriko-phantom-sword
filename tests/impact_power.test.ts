import { describe, expect, test } from 'bun:test';
import { DMG_KINDS, ITEM_MAP } from '../src/game/defs';
import { computeStats, IMPACT, impactScale, impPower } from '../src/game/rules';

const SHOP0 = { hp: 0, power: 0, speed: 0, xp: 0, reroll: 0, magnet: 0, revive: 0 };
const pas = (id: string, level: number) => ({ id, level });

describe('衝撃力（物理演算の攻撃力）', () => {
  test('何も持っていなければ 0 で、衝撃ダメージは等倍', () => {
    const s = computeStats([], SHOP0);
    expect(s.imp).toBe(0);
    expect(impactScale(0)).toBe(1);
  });
  test('衝撃力 1 につき、衝撃ダメージが 1% 伸びる', () => {
    expect(impactScale(50)).toBeCloseTo(1.5);
    expect(impactScale(200)).toBeCloseTo(3);
    expect(impactScale(-10)).toBe(1);
  });
  test('吹き飛ばす力を上げた分が衝撃力になる（厚底ローファー Lv5 で吹き飛ばす力 2 倍）', () => {
    const s = computeStats([pas('atsuzoko', 5)], SHOP0);
    expect(s.knockback).toBeCloseTo(2);
    expect(s.imp).toBeCloseTo(IMPACT.knock);
  });
  test('棒の重さを上げた分も衝撃力になる（置き勉しない主義 Lv5）', () => {
    const s = computeStats([pas('omoi', 5)], SHOP0);
    expect(s.imp).toBeCloseTo(IMPACT.mass * 1.25);
  });
  test('ひざ蹴りは、レベルごとに衝撃力を足す', () => {
    expect(computeStats([pas('hizageri', 3)], SHOP0).imp).toBeCloseTo(3 * IMPACT.hizageri);
  });
  test('アイテムの衝撃力は足し算、衝撃力の倍率は全体に掛かる', () => {
    expect(computeStats([], SHOP0, ['houngan']).imp).toBeCloseTo(ITEM_MAP.houngan.stats!.imp!);
    const both = computeStats([pas('atsuzoko', 5)], SHOP0, ['butsuri']);
    expect(both.imp).toBeCloseTo((IMPACT.knock + ITEM_MAP.butsuri.stats!.imp!) * (1 + ITEM_MAP.butsuri.stats!.impMul!));
  });
  test('吹き飛ばす力や棒の重さが下がっても、衝撃力はマイナスにならない', () => {
    expect(impPower({ imp: 0, knockback: 0.5, weaponMass: 0.8, impMul: 1 })).toBe(0);
  });
  test('衝撃の説明に、衝撃力で伸びることを書く', () => {
    expect(DMG_KINDS.impact.desc).toContain('衝撃力');
  });
});
