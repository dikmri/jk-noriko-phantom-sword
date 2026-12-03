import { describe, expect, test } from 'bun:test';
import { decodeReplay, encodeReplay, fnv1a, FrameRec, qDt, qMouse, Replay, REPLAY_KEYS } from '../src/net/replay';

function sample(n: number): Replay {
  const frames: FrameRec[] = [];
  for (let i = 0; i < n; i++) {
    frames.push({ dt: qDt(1 / 144 + (i % 7) * 0.0003), dx: qMouse(Math.sin(i) * 13.37), dy: qMouse(-i % 5), down: i % 3 ? 1 | 4 : 0, hit: i % 50 === 0 ? 2 : 0 });
  }
  return {
    v: 1, ver: 'abc1234', seed: 987654321, mode: 'speed', runId: 'run-1', stage: 'yard', weapon: 'stick',
    motion: { id: 'm', name: 'じぶん流', keys: [], ease: 'linear' } as unknown as Replay['motion'],
    settings: { sens: 1.2, invertY: false }, name: 'ノリコ', ua: 'test',
    frames,
    events: [{ f: 10, t: 'lv', a: 'pick', i: 2 }, { f: 99, t: 'next', stage: 'ski' }],
    checks: [[600, 'abcd1234']],
    result: { timeMs: 123456, level: 50, kills: 999, route: ['yard', 'ski', 'akiba'], finalHash: 'ffff0000' },
  };
}

describe('リプレイの記録形式', () => {
  test('詰めて戻すと、すべてのフレームと出来事が元どおりになる', () => {
    const r = sample(3000);
    const back = decodeReplay(encodeReplay(r));
    expect(back.frames.length).toBe(3000);
    expect(back.frames).toEqual(r.frames);
    expect(back.events).toEqual(r.events);
    expect(back.checks).toEqual(r.checks);
    expect(back.result).toEqual(r.result);
    expect(back.seed).toBe(r.seed);
    expect(back.name).toBe('ノリコ');
  });

  test('時間とマウスの量は、決まった細かさに丸める（記録と再生で同じ値を使うため）', () => {
    expect(qDt(0.0069444)).toBeCloseTo(0.0069, 6);
    expect(qDt(9)).toBeCloseTo(6.5535, 6);
    expect(qMouse(3.03)).toBe(3);
    expect(qMouse(-1.53)).toBe(-1.5);
    // 丸めた値をもう一度丸めても変わらない
    for (const v of [0.0123, 1 / 60, 1 / 144]) expect(qDt(qDt(v))).toBe(qDt(v));
  });

  test('1 フレームあたり、詰めたあと 8 バイトより小さい', () => {
    const r = sample(10000);
    expect(encodeReplay(r).length).toBeLessThan(10000 * 8 + 2000);
  });

  test('記録できるキーの一覧に、ゲームで使うキーがそろっている', () => {
    for (const k of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyJ']) expect(REPLAY_KEYS.down as readonly string[]).toContain(k);
    for (const k of ['Space', 'ShiftLeft', 'ShiftRight', 'Escape', 'KeyP']) expect(REPLAY_KEYS.hit as readonly string[]).toContain(k);
  });

  test('壊れたデータは読まない', () => {
    expect(() => decodeReplay(new Uint8Array([1, 2, 3]))).toThrow();
  });

  test('FNV-1a は同じ文字列から同じ値を出す', () => {
    expect(fnv1a('abc')).toBe(fnv1a('abc'));
    expect(fnv1a('abc')).not.toBe(fnv1a('abd'));
    expect(fnv1a('abc')).toMatch(/^[0-9a-f]{8}$/);
  });
});
