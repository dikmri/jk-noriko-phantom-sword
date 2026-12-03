/**
 * 動作確認用（?debug=1 のときだけ使う）: スピードアタックを決まった入力で遊んで記録し、すぐ再生して同じ結果になるかを確かめる。
 * 人の操作の代わりに、決まった模様のキーとマウスの入力を作り、レベルアップは少し待ってから選ぶ。
 */
import type { Assets } from '../core/assets';
import type { AudioSys } from '../core/audio';
import type { Engine } from '../core/engine';
import type { Input } from '../core/input';
import { seedRnd, unseedRnd } from '../core/rand';
import type { SaveData } from '../core/save';
import type { StageDef, StageId } from '../game/defs';
import type { Carry, Game, GameHooks, LevelUpAnswer, ResultData } from '../game/game';
import type { Choice } from '../game/rules';
import { PRESET_MOTIONS } from '../motion/motion';
import { FrameInput } from './frameInput';
import type { Replay } from './replay';
import { ReplayOutcome, ReplayPlayer } from './replayPlayer';
import { createSpeedStage, Recorder, SpeedCfg, speedSave, speedStageChoices, stateHash } from './speedFlow';

/** 次のタスクまで待つ（setTimeout と違い、画面が隠れていても間引かれない） */
const macrotask = () =>
  new Promise<void>((r) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => r();
    ch.port2.postMessage(0);
  });

export interface SelfTestOpts {
  frames: number;
  seed: number;
  stage: StageId;
  weapon?: string;
  /** 面を作った直後に加える手（記録と再生の両方に同じものを加える） */
  prep?: (g: Game) => void;
  /** 毎フレームの前に加える手（記録と再生の両方に同じものを加える） */
  tick?: (g: Game, f: number) => void;
}

export async function speedSelfTest(
  deps: { engine: Engine; audio: AudioSys; assets: Assets; ui: HTMLElement; save: SaveData },
  real: Input,
  o: SelfTestOpts,
): Promise<{ replay: Replay; rec: { frames: number; events: number; final: string | null; time: number }; outcome: ReplayOutcome; ms: number }> {
  const t0 = performance.now();
  const cfg: SpeedCfg = { weaponId: o.weapon ?? 'excalibur', motion: deps.save.motions[0] ?? PRESET_MOTIONS[0], settings: { sens: 1.1, invertY: false } };
  const d4 = { engine: deps.engine, audio: deps.audio, assets: deps.assets, ui: deps.ui };
  seedRnd(o.seed);
  const rec = new Recorder();
  const input = new FrameInput(real);
  const save = speedSave(deps.save, cfg.settings);
  type P = { kind: 'lv'; choices: Choice[]; res: (a: LevelUpAnswer) => void } | { kind: 'chest'; res: () => void } | { kind: 'resume'; res: (a: 'resume' | 'quit') => void };
  let pending: P | null = null;
  let next: { carry: Carry; choices: StageDef[] } | null = null;
  let ended: { hash: string; result: ResultData } | null = null;
  let game: Game;
  const hooks: GameHooks = {
    levelUp: (choices) => new Promise<LevelUpAnswer>((res) => (pending = { kind: 'lv', choices, res })),
    chest: () => new Promise<void>((res) => (pending = { kind: 'chest', res })),
    pause: () => new Promise<'resume' | 'quit'>((res) => (pending = { kind: 'resume', res })),
    result: (result) => (ended = { hash: stateHash(game), result }),
    stageClear: (carry) => (next = { carry, choices: speedStageChoices(carry.visited) }),
    quit: () => {},
  };
  game = await createSpeedStage(d4, input, hooks, cfg, save, o.stage, null);
  game.skipRender = true;
  o.prep?.(game);
  let waitLv = 0;
  for (let i = 0; i < o.frames && !ended; i++) {
    // 人の操作の代わり: 歩き回り、振り、ときどきダッシュとジャンプ、マウスで向きを変える
    real.keys.clear();
    const phase = Math.floor(i / 180) % 4;
    real.keys.add(['KeyW', 'KeyD', 'KeyS', 'KeyA'][phase]);
    if (i % 400 < 200) real.keys.add('KeyW');
    real.pressed.clear();
    if (i % 97 === 0) real.pressed.add('ShiftLeft');
    if (i % 151 === 0) real.pressed.add('Space');
    real.buttons.clear();
    if (i % 60 < 40) real.buttons.add(0);
    real.mouseDX = Math.sin(i / 37) * 7.3 + (i % 11) * 0.11;
    real.mouseDY = Math.cos(i / 53) * 1.7;
    const fr = input.capture(1 / 144 + (i % 5) * 0.0007);
    rec.frames.push(fr);
    o.tick?.(game, i);
    game.frame(fr.dt);
    rec.afterFrame(game);
    real.endFrame();
    // 外からの一時停止（画面固定が外れたとき）を 1 回だけ試す
    if (i === 2000 && game.state === 'playing') {
      void game.pause();
      if ((game.state as string) === 'paused') rec.event({ t: 'pause' });
    }
    // 出来事は「フレームとフレームの間」に答える
    const p = pending as P | null;
    if (p) {
      if (++waitLv < 9) continue;
      waitLv = 0;
      pending = null;
      if (p.kind === 'lv') {
        const idx = i % 3 === 0 && p.choices.length > 1 ? 1 : 0;
        if (i % 13 === 0) {
          rec.event({ t: 'lv', a: 'reroll' });
          p.res({ action: 'reroll' });
        } else {
          rec.event({ t: 'lv', a: 'pick', i: idx });
          p.res({ pick: p.choices[idx] });
        }
      } else if (p.kind === 'chest') {
        rec.event({ t: 'chest' });
        p.res();
      } else {
        rec.event({ t: 'resume', a: 'resume', s: { sens: 1.3, invertY: false } });
        save.settings = { ...save.settings, sens: 1.3 };
        p.res('resume');
      }
      await macrotask();
    }
    const n = next as { carry: Carry; choices: StageDef[] } | null;
    if (n) {
      next = null;
      const stage = n.choices[1]?.id ?? n.choices[0].id;
      rec.event({ t: 'next', stage });
      game.dispose();
      game = await createSpeedStage(d4, input, hooks, cfg, save, stage, n.carry);
      game.skipRender = true;
      o.prep?.(game);
    }
  }
  const end = ended as { hash: string; result: ResultData } | null;
  const finalHash = end ? end.hash : stateHash(game);
  const replay: Replay = {
    v: 1, ver: 'selftest', seed: o.seed, mode: 'speed', runId: 'selftest', stage: o.stage, weapon: cfg.weaponId, motion: cfg.motion, settings: cfg.settings,
    name: 'selftest', ua: navigator.userAgent, frames: rec.frames, events: rec.events, checks: rec.checks,
    result: { timeMs: end ? Math.round(end.result.time * 1000) : Math.round(game.totalTime * 1000), level: game.level, kills: game.run.kills, route: end ? end.result.route.map((s) => s.id) : [], finalHash },
  };
  const recInfo = { frames: rec.frames.length, events: rec.events.length, final: end ? end.hash : null, time: game.totalTime };
  game.dispose();
  unseedRnd();
  // 結果で終わっていない記録は、最後のフレームの指紋で比べる
  const player = new ReplayPlayer(deps, replay, true, o.prep, o.tick);
  let outcome = await player.run();
  if (!end && player.game) {
    const h = stateHash(player.game);
    outcome = { ...outcome, ok: outcome.reason === 'final' && h === finalHash, finalHash: h };
  }
  player.dispose();
  return { replay, rec: recInfo, outcome, ms: Math.round(performance.now() - t0) };
}
