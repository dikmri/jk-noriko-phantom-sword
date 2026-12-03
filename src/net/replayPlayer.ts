/**
 * リプレイを再生する（見る・検証する）。
 * 遊んだときと同じ順番でゲームを動かし、途中と最後の指紋が記録と同じになるかを比べる。
 */
import type { Assets } from '../core/assets';
import type { AudioSys } from '../core/audio';
import type { Engine } from '../core/engine';
import { seedRnd, unseedRnd } from '../core/rand';
import type { SaveData } from '../core/save';
import type { StageDef } from '../game/defs';
import type { Carry, Game, GameHooks, LevelUpAnswer, ResultData } from '../game/game';
import type { Choice } from '../game/rules';
import { log } from '../log';
import { FrameInput } from './frameInput';
import type { Replay, ReplayEvent } from './replay';
import { CHECK_EVERY, createSpeedStage, speedSave, speedStageChoices, stateHash } from './speedFlow';

export interface ReplayOutcome {
  /** 最後まで再生でき、結果が記録と同じだった */
  ok: boolean;
  /** 食い違ったときの理由（diverged: 途中の指紋 / event: 出来事の順番 / final: 最後の指紋 / stopped: 途中でやめた） */
  reason?: 'diverged' | 'event' | 'final' | 'stopped' | 'error';
  atFrame?: number;
  finalHash?: string;
  result?: ResultData;
}

type Pending =
  | { kind: 'lv'; choices: Choice[]; res: (a: LevelUpAnswer) => void }
  | { kind: 'chest'; res: () => void }
  | { kind: 'resume'; res: (a: 'resume' | 'quit') => void };

const nextRaf = () => new Promise<number>((r) => requestAnimationFrame(r));
/** 次のタスクまで待つ（setTimeout と違い、画面が隠れていても間引かれない） */
const macrotask = () =>
  new Promise<void>((r) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => r();
    ch.port2.postMessage(0);
  });

export class ReplayPlayer {
  /** 再生の速さ（1 = 実時間） */
  speed = 1;
  paused = false;
  game: Game | null = null;
  /** 再生したフレーム数 */
  f = 0;
  private input = new FrameInput(null);
  private pending: Pending | null = null;
  private next: { carry: Carry; choices: StageDef[] } | null = null;
  private ended: { hash: string; result: ResultData } | null = null;
  private stopped = false;
  private save: SaveData;

  constructor(
    private deps: { engine: Engine; audio: AudioSys; assets: Assets; ui: HTMLElement; save: SaveData },
    readonly r: Replay,
    /** verify: 描かずに最速で再生する（検証） */
    private verify: boolean,
    /** 動作確認用: 面を作った直後に、記録したときと同じ手を加える */
    private prep?: (g: Game) => void,
    /** 動作確認用: 毎フレームの前に、記録したときと同じ手を加える */
    private tick?: (g: Game, f: number) => void,
  ) {
    this.save = speedSave(deps.save, r.settings);
  }

  get total(): number {
    return this.r.frames.length;
  }

  stop(): void {
    this.stopped = true;
  }

  private hooks: GameHooks = {
    levelUp: (choices) => new Promise<LevelUpAnswer>((res) => (this.pending = { kind: 'lv', choices, res })),
    chest: () => new Promise<void>((res) => (this.pending = { kind: 'chest', res })),
    pause: () => new Promise<'resume' | 'quit'>((res) => (this.pending = { kind: 'resume', res })),
    result: (result) => {
      if (this.game) this.ended = { hash: stateHash(this.game), result };
    },
    stageClear: (carry) => {
      // 遊んだときと同じく、ここで次の面の候補を決める（乱数を同じ順に使う）
      this.next = { carry, choices: speedStageChoices(carry.visited) };
    },
    quit: () => {},
  };

  private deps4() {
    return { engine: this.deps.engine, audio: this.deps.audio, assets: this.deps.assets, ui: this.deps.ui };
  }

  /** 出来事を 1 つ当てはめる。順番が合わなければ false（食い違い）。 */
  private async apply(e: ReplayEvent): Promise<boolean> {
    const p = this.pending;
    switch (e.t) {
      case 'lv': {
        if (p?.kind !== 'lv') return false;
        this.pending = null;
        const c = e.i !== undefined ? p.choices[e.i] : undefined;
        if ((e.a === 'pick' || e.a === 'banish') && !c) return false;
        p.res(e.a === 'pick' ? { pick: c } : e.a === 'banish' ? { banish: c } : { action: e.a });
        return true;
      }
      case 'chest':
        if (p?.kind !== 'chest') return false;
        this.pending = null;
        p.res();
        return true;
      case 'pause':
        if (!this.game) return false;
        void this.game.pause();
        return true;
      case 'resume':
        if (p?.kind !== 'resume') return false;
        this.pending = null;
        if (e.s) this.save.settings = { ...this.save.settings, sens: e.s.sens, invertY: e.s.invertY };
        p.res(e.a);
        return true;
      case 'next': {
        const n = this.next;
        if (!n || !n.choices.some((c) => c.id === e.stage)) return false;
        this.next = null;
        this.game?.dispose();
        this.game = null;
        this.game = await createSpeedStage(this.deps4(), this.input, this.hooks, { weaponId: this.r.weapon, motion: this.r.motion, settings: this.r.settings }, this.save, e.stage, n.carry);
        this.game.skipRender = this.verify;
        this.prep?.(this.game);
        return true;
      }
      case 'quitNext':
        if (!this.game || !this.next) return false;
        this.game.leaveAfterClear();
        return true;
    }
    return false;
  }

  /** 最後まで再生する。onFrame は描いたフレームごとに呼ぶ（進み具合の表示）。 */
  async run(onFrame?: (p: ReplayPlayer) => void): Promise<ReplayOutcome> {
    const r = this.r;
    const checks = new Map(r.checks);
    const out = (o: ReplayOutcome): ReplayOutcome => {
      log('replay.end', { runId: r.runId, verify: this.verify }, { ...o, result: undefined, frames: this.f, total: this.total });
      return o;
    };
    try {
      seedRnd(r.seed);
      this.game = await createSpeedStage(this.deps4(), this.input, this.hooks, { weaponId: r.weapon, motion: r.motion, settings: r.settings }, this.save, r.stage, null);
      this.game.skipRender = this.verify;
      this.prep?.(this.game);
      let ev = 0;
      let budget = 0;
      let lastYield = performance.now();
      for (;;) {
        if (this.stopped) return out({ ok: false, reason: 'stopped', atFrame: this.f });
        // このフレームの前（= 前のフレームのあと）に起きた出来事。最後のフレームのあとの出来事（下校するなど）もここで当てはめる
        while (ev < r.events.length && r.events[ev].f === this.f) {
          if (!(await this.apply(r.events[ev]))) return out({ ok: false, reason: 'event', atFrame: this.f });
          ev++;
          await macrotask();
        }
        if (this.ended || this.f >= this.total) break;
        const g = this.game;
        if (!g) return out({ ok: false, reason: 'event', atFrame: this.f });
        const rec = r.frames[this.f];
        if (!this.verify) {
          // 実時間に合わせて進める。速さが 2 倍以上なら、まとめて進めて最後のフレームだけ描く
          while (budget < rec.dt) {
            const t0 = performance.now();
            await nextRaf();
            if (this.stopped) return out({ ok: false, reason: 'stopped', atFrame: this.f });
            if (!this.paused) budget = Math.min(budget + ((performance.now() - t0) / 1000) * this.speed, 0.25 * this.speed + rec.dt);
            else g.skipRender = true;
          }
          budget -= rec.dt;
          g.skipRender = budget >= (r.frames[this.f + 1]?.dt ?? Infinity);
        } else if (performance.now() - lastYield > 30) {
          await macrotask();
          lastYield = performance.now();
        }
        this.input.load(rec);
        this.tick?.(g, this.f);
        g.frame(rec.dt);
        this.f++;
        if (!g.skipRender) onFrame?.(this);
        const want = checks.get(this.f);
        if (want && want !== stateHash(g)) return out({ ok: false, reason: 'diverged', atFrame: this.f });
        if (this.ended) break;
      }
      const end = this.ended as { hash: string; result: ResultData } | null;
      if (!end) return out({ ok: false, reason: 'final', atFrame: this.f });
      const ok = !!r.result && end.hash === r.result.finalHash && Math.round(end.result.time * 1000) === r.result.timeMs;
      return out({ ok, reason: ok ? undefined : 'final', atFrame: this.f, finalHash: end.hash, result: end.result });
    } catch (e) {
      log('exception.replay', { message: String(e) }, { stack: (e as Error).stack ?? null, frame: this.f });
      return out({ ok: false, reason: 'error', atFrame: this.f });
    }
  }

  /** 片づける（ゲームを消し、乱数を元に戻す）。 */
  dispose(): void {
    this.stopped = true;
    this.game?.dispose();
    this.game = null;
    unseedRnd();
  }
}
