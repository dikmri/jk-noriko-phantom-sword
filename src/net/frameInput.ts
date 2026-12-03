import type { Input } from '../core/input';
import { BTN0_BIT, CLICK2_BIT, FrameRec, qDt, qMouse, REPLAY_KEYS } from './replay';

/** ゲームが読む入力。実物の Input と、記録・再生用の FrameInput の両方がこれを満たす。 */
export interface GameInput {
  down(code: string): boolean;
  hit(code: string): boolean;
  buttons: Set<number>;
  clicked: Set<number>;
  mouseDX: number;
  mouseDY: number;
  readonly locked: boolean;
  readonly dragLook: boolean;
  menuCursor(on: boolean): void;
  requestLock(): void;
  releaseLock(): void;
}

const DOWN = REPLAY_KEYS.down as readonly string[];
const HIT = REPLAY_KEYS.hit as readonly string[];

/**
 * 1 フレーム分の入力（スピードアタックとリプレイで使う）。
 * 記録するとき: 実物の入力から、記録する形（丸めた値）に取りこみ、ゲームにはその値だけを見せる。
 * 再生するとき: 記録から読みこむ。
 * どちらもゲームが見る値は同じになるので、同じ結果になる。
 */
export class FrameInput implements GameInput {
  buttons = new Set<number>();
  clicked = new Set<number>();
  mouseDX = 0;
  mouseDY = 0;
  private downBits = 0;
  private hitBits = 0;

  /** real: 記録するときの実物の入力（再生するときは null） */
  constructor(private real: Input | null) {}

  get locked(): boolean {
    return this.real ? this.real.locked : true;
  }

  get dragLook(): boolean {
    return this.real ? this.real.dragLook : false;
  }

  down(code: string): boolean {
    const i = DOWN.indexOf(code);
    return i >= 0 && (this.downBits & (1 << i)) !== 0;
  }

  hit(code: string): boolean {
    const i = HIT.indexOf(code);
    return i >= 0 && (this.hitBits & (1 << i)) !== 0;
  }

  menuCursor(on: boolean): void {
    this.real?.menuCursor(on);
  }

  requestLock(): void {
    this.real?.requestLock();
  }

  releaseLock(): void {
    this.real?.releaseLock();
  }

  /** 実物の入力から、このフレームの分を取りこむ（記録する形に丸める）。返す値をそのまま記録する。 */
  capture(dt: number): FrameRec {
    const r = this.real;
    let down = 0;
    let hit = 0;
    let dx = 0;
    let dy = 0;
    if (r) {
      for (let i = 0; i < DOWN.length; i++) if (r.down(DOWN[i])) down |= 1 << i;
      if (r.buttons.has(0)) down |= BTN0_BIT;
      for (let i = 0; i < HIT.length; i++) if (r.hit(HIT[i])) hit |= 1 << i;
      if (r.clicked.has(2)) hit |= CLICK2_BIT;
      dx = qMouse(r.mouseDX);
      dy = qMouse(r.mouseDY);
    }
    const rec: FrameRec = { dt: qDt(dt), dx, dy, down, hit };
    this.load(rec);
    return rec;
  }

  /** 記録から読みこむ。 */
  load(rec: FrameRec): void {
    this.downBits = rec.down;
    this.hitBits = rec.hit;
    this.mouseDX = rec.dx;
    this.mouseDY = rec.dy;
    this.buttons.clear();
    if (rec.down & BTN0_BIT) this.buttons.add(0);
    this.clicked.clear();
    if (rec.hit & CLICK2_BIT) this.clicked.add(2);
  }
}
