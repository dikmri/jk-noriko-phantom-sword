/**
 * スピードアタックの流れのうち、遊ぶときとリプレイで同じでなければならない部分。
 * ここで乱数（rnd）を使う順番を、遊ぶときとリプレイで必ずそろえる。
 */
import type { Assets } from '../core/assets';
import type { AudioSys } from '../core/audio';
import type { Engine } from '../core/engine';
import { rnd, rndCalls } from '../core/rand';
import type { SaveData } from '../core/save';
import { SHOP, ShopLevels, StageDef, StageId, STAGES, WEAPONS } from '../game/defs';
import { Carry, Game, GameHooks } from '../game/game';
import { nextStageChoices } from '../game/rules';
import type { Motion } from '../motion/motion';
import type { GameInput } from './frameInput';
import { fnv1a, FrameRec, Replay, ReplayEvent } from './replay';

export interface SpeedCfg {
  weaponId: string;
  motion: Motion;
  settings: { sens: number; invertY: boolean };
}

/**
 * スピードアタック用のセーブの写し。購買部の強化（替えの制服も）は、全部を最大にする（全員同じ条件）。
 * 感度と上下反転だけ、遊ぶ人の設定を使う（リプレイには記録した値を入れる）。
 */
export function speedSave(base: SaveData, settings: { sens: number; invertY: boolean }): SaveData {
  const s = JSON.parse(JSON.stringify(base)) as SaveData;
  s.shop = Object.fromEntries(SHOP.map((it) => [it.id, it.max])) as unknown as ShopLevels;
  s.settings = { ...s.settings, sens: settings.sens, invertY: settings.invertY };
  return s;
}

/** 面を 1 つ作る（乱数で種を決めてから作る）。 */
export function createSpeedStage(
  deps: { engine: Engine; audio: AudioSys; assets: Assets; ui: HTMLElement },
  input: GameInput,
  hooks: GameHooks,
  cfg: SpeedCfg,
  save: SaveData,
  stageId: StageId,
  carry: Carry | null,
): Promise<Game> {
  const weapon = WEAPONS.find((w) => w.id === cfg.weaponId) ?? WEAPONS[0];
  const seed = (rnd() * 0xffffffff) >>> 0;
  return Game.create(
    { engine: deps.engine, input, audio: deps.audio, assets: deps.assets, save, ui: deps.ui, hooks },
    { weapon, motion: cfg.motion, ruleId: 'normal', stageId, difficultyId: 'normal', seed, mode: 'speed', carry, ranked: true },
  );
}

/** 次の面の候補（乱数を使う）。 */
export function speedStageChoices(visited: StageId[]): StageDef[] {
  return nextStageChoices(STAGES.map((s) => s.id), visited, rnd, 3).map((id) => STAGES.find((s) => s.id === id)!);
}

/** ゲームの状態の指紋。途中と最後に記録し、再生したときに同じになるかを比べる。 */
export function stateHash(g: Game): string {
  const p = g.player.pos;
  return fnv1a(
    [g.stageNo, Math.round(g.time * 1000), Math.round(g.progress * 100), g.level, g.run.kills, Math.round(g.player.hp * 100), Math.round(p.x * 1000), Math.round(p.y * 1000), Math.round(p.z * 1000), g.enemies.count, rndCalls()].join(','),
  );
}

/** 途中の指紋を残す間隔（フレーム） */
export const CHECK_EVERY = 600;

/** 遊んでいる間の記録。 */
export class Recorder {
  frames: FrameRec[] = [];
  events: ReplayEvent[] = [];
  checks: [number, string][] = [];
  /** これまでに記録したフレーム数（出来事は「このフレーム数を終えた直後」に起きたものとして記録する） */
  get f(): number {
    return this.frames.length;
  }

  event(e: DistributiveOmit<ReplayEvent, 'f'>): void {
    this.events.push({ ...e, f: this.f } as ReplayEvent);
  }

  afterFrame(g: Game): void {
    if (this.f % CHECK_EVERY === 0) this.checks.push([this.f, stateHash(g)]);
  }

  /** 記録した実時間の合計（ミリ秒）。 */
  realMs(): number {
    let s = 0;
    for (const f of this.frames) s += f.dt;
    return Math.round(s * 1000);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type { Replay };
