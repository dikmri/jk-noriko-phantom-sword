/**
 * ゲームの計算に使う乱数。
 *
 * 見た目（パーティクル・効果音・three.js の内部 ID など）は Math.random のままにし、ゲームの計算だけこちらを使う。
 * こうすると、描き方（画質・画面の大きさ・早送りで描かない）が違っても、同じ種と同じ入力からは必ず同じ結果になる
 * （リプレイとランキングの検証に使う）。
 */

/** mulberry32。速くて、32 ビットの種から同じ並びを作れる。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let gen: () => number = mulberry32((Math.random() * 0x100000000) >>> 0);
let seeded = false;
let calls = 0;

/** ゲームの計算用の乱数（0 以上 1 未満）。 */
export function rnd(): number {
  calls++;
  return gen();
}

/** 種を決める（スピードアタックとリプレイの始めに呼ぶ）。 */
export function seedRnd(seed: number): void {
  gen = mulberry32(seed);
  seeded = true;
  calls = 0;
}

/** 種を決めずに使う状態へ戻す（ふつうのモード）。 */
export function unseedRnd(): void {
  gen = mulberry32((Math.random() * 0x100000000) >>> 0);
  seeded = false;
  calls = 0;
}

/** 種を決めてから乱数を何回使ったか（リプレイの食い違いを調べるのに使う）。 */
export function rndCalls(): number {
  return calls;
}

export function rndSeeded(): boolean {
  return seeded;
}
