/**
 * リプレイ: スピードアタックの 1 回分の入力をすべて記録したもの。
 * 同じ種（サーバーが決める）・同じゲームのコード・同じ入力から、必ず同じ結果になる。
 * これを再生して、ランキングに送られた結果と同じになるかを確かめる（チートの検出）。
 *
 * 形式: "JKR1" + ヘッダーの長さ(4 バイト) + ヘッダー(JSON) + フレーム（列ごとに可変長整数で詰めたもの）
 * 送るときは、さらに gzip で縮める（compressReplay）。
 */
import type { StageId } from '../game/defs';
import type { Motion } from '../motion/motion';

/** 記録するキー。down: 押している間 / hit: 押した瞬間。順番がビットの位置になるので、足すときは末尾に足す */
export const REPLAY_KEYS = {
  down: ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyJ'] as const,
  hit: ['Space', 'ShiftLeft', 'ShiftRight', 'Escape', 'KeyP'] as const,
};
/** down の次のビット: 左ボタンを押している / hit の次のビット: 右クリックした */
export const BTN0_BIT = 1 << REPLAY_KEYS.down.length;
export const CLICK2_BIT = 1 << REPLAY_KEYS.hit.length;

export interface FrameRec {
  /** 実時間（秒）。qDt で丸めた値 */
  dt: number;
  /** マウスの移動量。qMouse で丸めた値 */
  dx: number;
  dy: number;
  down: number;
  hit: number;
}

export type ReplayEvent =
  | { f: number; t: 'lv'; a: 'pick' | 'reroll' | 'skip' | 'banish'; i?: number }
  | { f: number; t: 'chest' }
  | { f: number; t: 'pause' }
  | { f: number; t: 'resume'; a: 'resume' | 'quit'; s?: { sens: number; invertY: boolean } }
  | { f: number; t: 'next'; stage: StageId }
  | { f: number; t: 'quitNext' };

export interface ReplayResult {
  /** スコア（ゲーム内の時間、ミリ秒） */
  timeMs: number;
  level: number;
  kills: number;
  route: StageId[];
  /** 終わったときの状態の指紋 */
  finalHash: string;
}

export interface Replay {
  v: 1;
  /** ゲームのコードの版（違う版では再生できない） */
  ver: string;
  seed: number;
  mode: 'speed';
  runId: string;
  /** 最初の面 */
  stage: StageId;
  weapon: string;
  motion: Motion;
  settings: { sens: number; invertY: boolean };
  name: string;
  /** 記録したブラウザ（JavaScript エンジンが違うと、計算の細かい結果が変わることがある） */
  ua: string;
  frames: FrameRec[];
  events: ReplayEvent[];
  /** 途中の状態の指紋 [フレーム番号, 指紋]（食い違った場所を見つける） */
  checks: [number, string][];
  result: ReplayResult | null;
}

/** 実時間を 0.1 ミリ秒の細かさに丸める（6.5535 秒まで）。 */
export function qDt(dt: number): number {
  return Math.min(65535, Math.max(0, Math.round(dt * 10000))) / 10000;
}

/** マウスの移動量を 1/16 ピクセルの細かさに丸める。 */
export function qMouse(v: number): number {
  // -0 は 0 にそろえる（詰めて戻すと 0 になるため）
  return Math.round(v * 16) / 16 || 0;
}

/** FNV-1a（32 ビット）。状態の指紋に使う。 */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// ------------------------------------------------------------------ 可変長整数
class Writer {
  buf = new Uint8Array(1024);
  n = 0;
  private grow(k: number): void {
    if (this.n + k <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.n + k) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  u(v: number): void {
    this.grow(10);
    let x = Math.floor(v);
    while (x >= 0x80) {
      this.buf[this.n++] = (x & 0x7f) | 0x80;
      x = Math.floor(x / 128);
    }
    this.buf[this.n++] = x;
  }
  s(v: number): void {
    this.u(v >= 0 ? v * 2 : -v * 2 - 1);
  }
  bytes(b: Uint8Array): void {
    this.grow(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }
  out(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

class Reader {
  i = 0;
  constructor(private b: Uint8Array) {}
  u(): number {
    let x = 0;
    let m = 1;
    for (;;) {
      if (this.i >= this.b.length) throw new Error('replay: truncated');
      const c = this.b[this.i++];
      x += (c & 0x7f) * m;
      if (c < 0x80) return x;
      m *= 128;
      if (m > 2 ** 49) throw new Error('replay: bad varint');
    }
  }
  s(): number {
    const v = this.u();
    return v % 2 ? -(v + 1) / 2 : v / 2;
  }
}

const MAGIC = [0x4a, 0x4b, 0x52, 0x31]; // "JKR1"

/** リプレイをバイト列にする（gzip の前）。 */
export function encodeReplay(r: Replay): Uint8Array {
  const { frames, ...head } = r;
  const hj = new TextEncoder().encode(JSON.stringify({ ...head, n: frames.length }));
  const w = new Writer();
  w.bytes(new Uint8Array(MAGIC));
  w.bytes(new Uint8Array([hj.length & 255, (hj.length >> 8) & 255, (hj.length >> 16) & 255, (hj.length >>> 24) & 255]));
  w.bytes(hj);
  // 列ごとに並べる（同じ値が続きやすく、gzip でよく縮む）
  for (const f of frames) w.u(Math.round(f.dt * 10000));
  for (const f of frames) w.u(f.down);
  for (const f of frames) w.u(f.hit);
  for (const f of frames) w.s(Math.round(f.dx * 16));
  for (const f of frames) w.s(Math.round(f.dy * 16));
  return w.out();
}

/** バイト列からリプレイに戻す。形が合わなければ例外。 */
export function decodeReplay(b: Uint8Array): Replay {
  if (b.length < 8 || MAGIC.some((m, i) => b[i] !== m)) throw new Error('replay: bad magic');
  const hl = b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24);
  if (hl <= 0 || 8 + hl > b.length) throw new Error('replay: bad header');
  const head = JSON.parse(new TextDecoder().decode(b.subarray(8, 8 + hl))) as Omit<Replay, 'frames'> & { n: number };
  const n = head.n;
  if (!Number.isInteger(n) || n < 0 || n > 5_000_000) throw new Error('replay: bad frame count');
  const r = new Reader(b.subarray(8 + hl));
  const dt = new Array<number>(n);
  const down = new Array<number>(n);
  const hit = new Array<number>(n);
  const dx = new Array<number>(n);
  for (let i = 0; i < n; i++) dt[i] = r.u() / 10000;
  for (let i = 0; i < n; i++) down[i] = r.u();
  for (let i = 0; i < n; i++) hit[i] = r.u();
  for (let i = 0; i < n; i++) dx[i] = r.s() / 16;
  const frames: FrameRec[] = new Array(n);
  for (let i = 0; i < n; i++) frames[i] = { dt: dt[i], dx: dx[i], dy: r.s() / 16, down: down[i], hit: hit[i] };
  const { n: _n, ...rest } = head;
  void _n;
  return { ...(rest as Omit<Replay, 'frames'>), frames };
}

/** gzip で縮める（ブラウザの CompressionStream）。 */
export async function compressReplay(r: Replay): Promise<Uint8Array> {
  const s = new Blob([encodeReplay(r) as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

export async function decompressReplay(gz: Uint8Array): Promise<Replay> {
  const s = new Blob([gz as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return decodeReplay(new Uint8Array(await new Response(s).arrayBuffer()));
}
