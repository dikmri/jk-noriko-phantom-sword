import { Assets } from './core/assets';
import { AudioSys } from './core/audio';
import { Engine } from './core/engine';
import { Input } from './core/input';
import { isUnlocked, loadSave, writeSave } from './core/save';
import { DIFFICULTIES, DifficultyId, difficultyUnlocked, GameMode, RULES, StageId, STAGES, WEAPONS, WeaponDef } from './game/defs';
import { nextStageChoices } from './game/rules';
import { PROP_MODELS } from './game/world';
import { Carry, Game, GameHooks, LevelUpAnswer } from './game/game';
import type { Choice } from './game/rules';
import { initLog, log } from './log';
import { Motion, PRESET_MOTIONS } from './motion/motion';
import { h } from './ui/dom';
import { MotionEditor } from './ui/motionEditor';
import { showChest, showLevelUp, showNextStage, showPause, showResult, showSettings, showShop, showStageSelect, showStory, showTitle, showWeaponSelect, UiDeps } from './ui/screens';
import { showSkillBook } from './ui/skillInfo';
import './ui/style.css';
import { rnd, seedRnd, unseedRnd } from './core/rand';
import type { SaveData } from './core/save';
import { adminKey, adminPending, errorText, fetchReplay, finishRun, GAME_VER, playerName, reportVerify, runInfo, setAdminKey, startRun, Ticket } from './net/api';
import { FrameInput } from './net/frameInput';
import { compressReplay, decompressReplay, Replay, ReplayEvent } from './net/replay';
import { ReplayOutcome, ReplayPlayer } from './net/replayPlayer';
import { createSpeedStage, Recorder, SpeedCfg, speedSave, speedStageChoices, stateHash } from './net/speedFlow';
import { fmtMs, showRanking, showReplayBar, showVerifyCover } from './ui/ranking';

initLog();

const canvas = document.getElementById('game') as HTMLCanvasElement;
const ui = document.getElementById('ui') as HTMLDivElement;
const engine = new Engine(canvas);
const input = new Input(canvas, ui);
const audio = new AudioSys();
const assets = new Assets();
const save = loadSave();

let game: Game | null = null;
let editor: MotionEditor | null = null;
let closeScreen: (() => void) | null = null;
let starting = false;

/** スピードアタックの 1 回分（記録と、ランキングの券） */
interface SpeedRun {
  ticket: Ticket | null;
  /** 券を取れなかった理由（ランキング対象外） */
  offline: string;
  rec: Recorder;
  input: FrameInput;
  cfg: SpeedCfg;
  save: SaveData;
  seed: number;
  stage: StageId;
  game: Game | null;
  /** 結果が出た（記録をやめる） */
  done: boolean;
  /** 途中で画面を離れた（合計 30 秒を超えたら、ランキング対象外） */
  left: boolean;
  hiddenAt: number;
  hiddenMs: number;
}
let speed: SpeedRun | null = null;
/** 見ている・検証しているリプレイ */
let replayer: ReplayPlayer | null = null;
/** 動作確認用: true の間は、画面の毎フレームの処理でゲームを進めない（__step で 1 フレームずつ進める） */
let manualStep = false;

function applySettings(): void {
  if (engine.quality !== save.settings.quality) engine.setQuality(save.settings.quality);
  audio.setVolume(save.settings.volume, save.settings.bgm);
  input.wantRaw = save.settings.rawMouse;
  if (game) game.fx.shakeScale = save.settings.shake;
}

const deps: UiDeps = { root: ui, audio, save, onSettings: applySettings };

function swap(next: (() => void) | null): void {
  closeScreen?.();
  closeScreen = next;
}

function closeEditor(): void {
  editor?.dispose();
  editor = null;
}

function endGame(): void {
  game?.dispose();
  game = null;
  (window as unknown as { __game: Game | null }).__game = null;
}

/** スピードアタックの記録をやめる（タイトルへ戻るときなど）。 */
function endSpeed(): void {
  if (!speed) return;
  speed = null;
  unseedRnd();
}

// ---------------------------------------------------------------- 画面の流れ
function toTitle(): void {
  log('screen', { name: 'title' });
  closeEditor();
  endGame();
  endSpeed();
  swap(
    showTitle(deps, (a) => {
      if (a === 'start') {
        if (!save.seenIntro) {
          save.seenIntro = true;
          writeSave(save);
          toStory(() => toEditor('sortie'));
        } else toEditor('sortie');
      } else if (a === 'dojo') toEditor('dojo');
      else if (a === 'shop') swap(showShop(deps, toTitle));
      else if (a === 'book') {
        log('screen', { name: 'book' });
        showSkillBook(ui, null, () => {}, (k) => audio.ui(k));
      }
      else if (a === 'ranking') toRanking(toTitle);
      else if (a === 'story') toStory(toTitle);
      else swap(showSettings(deps, toTitle));
    }),
  );
}

function toStory(next: () => void): void {
  log('screen', { name: 'story' });
  audio.music(['title'], 'title');
  swap(showStory(deps, next));
}

function toEditor(mode: 'sortie' | 'dojo'): void {
  log('screen', { name: 'motion', mode });
  swap(null);
  closeEditor();
  editor = new MotionEditor({ engine, assets, audio, save, root: ui }, {
    mode,
    onBack: toTitle,
    onDone: (m) => {
      if (mode === 'dojo') toTitle();
      else toStages(m);
    },
  });
}

function pickRule(): string {
  // 初めての登校は、特別な決まりなしで始める
  if (save.stats.runs === 0) return 'normal';
  return RULES[Math.floor(rnd() * RULES.length)].id;
}

function toStages(motion: Motion): void {
  log('screen', { name: 'stages' });
  closeEditor();
  swap(showStageSelect(deps, (s) => toWeapons(motion, s.id), () => toEditor('sortie'), () => toRanking(() => toStages(motion))));
}

function toWeapons(motion: Motion, stageId: StageId): void {
  log('screen', { name: 'weapons', stage: stageId });
  closeEditor();
  if (save.modeId === 'speed') {
    swap(showWeaponSelect(deps, RULES[0], (w) => void startSpeedRun(motion, w, stageId), () => toStages(motion), true));
    return;
  }
  const ruleId = pickRule();
  const rule = RULES.find((r) => r.id === ruleId)!;
  const mode: GameMode = save.modeId === 'endless' ? 'endless' : 'story';
  swap(showWeaponSelect(deps, rule, (w) => void startGame(motion, w, ruleId, stageId, undefined, mode), () => toStages(motion)));
}

const hooks: GameHooks = {
  levelUp: (choices, info) => showLevelUp(deps, choices, info),
  chest: (items, coins) => showChest(deps, items, coins),
  pause: (owned, stats) => showPause(deps, owned, stats),
  result: (r) => {
    const g = game;
    swap(
      showResult(deps, r, () => {
        if (!g) return toTitle();
        const w = WEAPONS.find((x) => x.id === g.weaponDef.id && isUnlocked(x, save)) ?? WEAPONS[0];
        // もう一度: 最初に選んだステージから、同じ遊び方で
        void startGame(g.motion, w, pickRule(), r.route[0]?.id ?? g.stageDef.id, undefined, r.mode);
      }, toTitle),
    );
  },
  stageClear: (next) => {
    const g = game;
    if (!g) return toTitle();
    const choices = nextStageChoices(STAGES.map((s) => s.id), next.visited, rnd, 3).map((id) => STAGES.find((s) => s.id === id)!);
    log('screen', { name: 'next', stageNo: next.stageNo, choices: choices.map((c) => c.id) });
    swap(
      showNextStage(deps, { cleared: next.stageNo - 1, level: next.level, time: next.time, kills: next.run.kills, choices }, (s) => {
        void startGame(g.motion, g.weaponDef, g.ruleDef.id, s.id, g.diff.id, 'story', next);
      }, () => {
        swap(null);
        g.leaveAfterClear();
      }),
    );
  },
  quit: toTitle,
};

async function startGame(motion: Motion, weapon: WeaponDef, ruleId: string, stageId: StageId, difficultyId?: DifficultyId, mode: GameMode = 'story', carry: Carry | null = null): Promise<void> {
  if (starting) return;
  starting = true;
  log('screen', { name: 'game', weapon: weapon.id, motion: motion.id, rule: ruleId, stage: stageId, mode, stageNo: carry?.stageNo ?? 1 });
  swap(null);
  closeEditor();
  endGame();
  const stage = STAGES.find((s) => s.id === stageId) ?? STAGES[0];
  // 難易度は、選べるもののうち最後に選んだもの
  const saved = DIFFICULTIES.find((d) => d.id === (difficultyId ?? save.difficultyId));
  const diff = saved && difficultyUnlocked(saved, save.stats) ? saved : DIFFICULTIES[0];
  const loading = h('div', { class: 'screen loading' }, carry ? `${carry.stageNo} 面: ${stage.name}へ移動中…` : `${stage.name}へ移動中…`);
  ui.appendChild(loading);
  try {
    input.requestLock();
    game = await Game.create({ engine, input, audio, assets, save, ui, hooks }, { weapon, motion, ruleId, stageId: stage.id, difficultyId: diff.id, seed: (rnd() * 0xffffffff) >>> 0, mode, carry });
    (window as unknown as { __game: Game }).__game = game;
  } catch (e) {
    log('exception.start', { message: String(e) }, { stack: (e as Error).stack ?? null });
    loading.textContent = `開始できなかった: ${String(e)}`;
    starting = false;
    return;
  }
  loading.remove();
  starting = false;
}

// 動作確認用（?debug=1 のときだけ）: ステージと武器を指定して、すぐに始める
if (new URLSearchParams(location.search).has('debug')) {
  // 遊ぶときの記録の流れを、1 フレームずつ動かして確かめる
  Object.assign(window as unknown as Record<string, unknown>, {
    __step: (dt: number) => step(dt),
    __manual: (on: boolean) => (manualStep = on),
    __input: input,
    __startSpeed: (stage: StageId, weapon = 'excalibur') => startSpeedRun(save.motions[0] ?? PRESET_MOTIONS[0], WEAPONS.find((w) => w.id === weapon) ?? WEAPONS[0], stage),
    __speed: () => speed,
    __verifyReplay: async (r: Replay) => {
      const p = new ReplayPlayer({ ...deps4(), save }, r, true);
      const o = await p.run();
      p.dispose();
      return o;
    },
  });
  (window as unknown as { __speedTest: unknown }).__speedTest = async (o: import('./net/selftest').SelfTestOpts) => {
    const m = await import('./net/selftest');
    endGame();
    return m.speedSelfTest({ engine, audio, assets, ui, save }, input, o);
  };
  (window as unknown as { __start: (stage: StageId, weapon?: string, diff?: DifficultyId, mode?: GameMode, carry?: Carry | null) => Promise<void> }).__start = (stage, weapon = 'stick', diff = 'normal', mode = 'story', carry = null) => {
    save.stats.clears = Math.max(save.stats.clears, 1);
    save.stats.hardClears = Math.max(save.stats.hardClears, 1);
    return startGame(save.motions[0] ?? PRESET_MOTIONS[0], WEAPONS.find((w) => w.id === weapon) ?? WEAPONS[0], 'normal', stage, diff, mode, carry);
  };
}

input.onLockChange = (locked) => {
  if (!locked && game && game.state === 'playing') {
    void game.pause();
    // スピードアタック: フレームとフレームの間に起きた一時停止として記録する
    if (speed && speed.game === game && !speed.done && (game.state as string) === 'paused') speed.rec.event({ t: 'pause' });
  }
};
document.addEventListener('visibilitychange', () => {
  const sp = speed;
  if (!sp || !sp.game || sp.done) return;
  if (document.hidden) sp.hiddenAt = performance.now();
  else if (sp.hiddenAt > 0) {
    sp.hiddenMs += performance.now() - sp.hiddenAt;
    sp.hiddenAt = 0;
    log('speed.hidden', { ms: Math.round(sp.hiddenMs) }, { frame: sp.rec.f });
    if (sp.hiddenMs > 30_000 && !sp.left) {
      sp.left = true;
      sp.game.hud.toast('画面を離れていた時間が長いため、この回はランキング対象外になりました', 'warn');
    }
  }
});
canvas.addEventListener('click', () => {
  audio.ensure();
  if (game && game.state === 'playing' && !input.locked) input.requestLock();
});

// ---------------------------------------------------------------- 読み込みと毎フレームの処理
async function boot(): Promise<void> {
  const loading = h('div', { class: 'screen loading' }, '読み込み中…');
  ui.appendChild(loading);
  const t0 = performance.now();
  const merged: [string, [number, number, number, number]][] = [
    ['e_pervert', [0.6, 1.7, 0.4, 0xc9b28a]], ['e_terrorist', [0.6, 1.7, 0.4, 0x4c5a3a]], ['e_bear', [1.0, 1.9, 0.8, 0x7a4a2a]], ['e_tank', [3.2, 2.2, 5.0, 0x787f54]], ['e_heli', [2.0, 2.4, 5.0, 0xc8b68c]],
    ...WEAPONS.map((w) => [w.model, [0.07, w.length, 0.07, 0x8a5a30]] as [string, [number, number, number, number]]),
    ...PROP_MODELS,
  ];
  const faces = ['neutral', 'blink', 'attack', 'hurt', 'happy', 'smug', 'dead'];
  try {
    await Promise.all([
      assets.loadScene('noriko'),
      ...merged.map(([n, f]) => assets.loadMerged(n, f)),
      ...faces.map((f) => assets.loadTexture(`face_${f}.png`, { flipY: false })),
      assets.loadTexture('ground.jpg', { repeat: true, fallback: 0xd9c59a }),
      assets.loadTexture('fence.jpg', { repeat: true, fallback: 0xb9b2a4 }),
      assets.loadTexture('wall_plain.jpg', { fallback: 0xe9dfc8 }),
      assets.loadTexture('wall_window.jpg', { fallback: 0xc9d8e6 }),
      assets.loadTexture('akiba_win.jpg', { fallback: 0x8a7a9a }),
      assets.loadTexture('akiba_shop.jpg', { fallback: 0xd8c8a8 }),
    ]);
  } catch (e) {
    log('exception.boot', { message: String(e) }, { stack: (e as Error).stack ?? null });
    loading.textContent = `読み込みに失敗した: ${String(e)}`;
    return;
  }
  log('boot.loaded', {}, { ms: Math.round(performance.now() - t0), placeholders: [...assets.merged.entries()].filter(([, m]) => m.placeholder).map(([n]) => n) });
  loading.remove();
  applySettings();
  toTitle();
  let last = performance.now();
  const loop = (now: number) => {
    const dt = (now - last) / 1000;
    last = now;
    if (!manualStep) step(dt);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  // ?replay=<番号>: リプレイを直接開く（ランキングから、別の版のゲームで開いたとき）
  const q = new URLSearchParams(location.search);
  const rid = q.get('replay');
  if (rid && /^[A-Za-z0-9_-]{8,64}$/.test(rid)) void openReplay(rid, toTitle);
  if (q.has('admin') && !adminKey()) {
    const k = window.prompt('管理者の鍵（この端末に保存します）');
    if (k) setAdminKey(k.trim());
  }
}

/** 1 フレーム分の処理。スピードアタックは、入力を記録する形に取りこんでから進める。 */
function step(dt: number): void {
  try {
    const sp = speed;
    if (game && sp && sp.game === game && !sp.done) {
      const fr = sp.input.capture(dt);
      sp.rec.frames.push(fr);
      game.frame(fr.dt);
      sp.rec.afterFrame(game);
    } else if (game) game.frame(dt);
    else if (editor) editor.frame(dt);
  } catch (e) {
    log('exception.frame', { message: String(e) }, { stack: (e as Error).stack ?? null });
    throw e;
  } finally {
    input.endFrame();
  }
}

// ================================================================ スピードアタック
const deps4 = () => ({ engine, audio, assets, ui });

function lvEvent(choices: Choice[], ans: LevelUpAnswer): DistributiveOmit<ReplayEvent, 'f'> {
  if (ans.pick) return { t: 'lv', a: 'pick', i: choices.indexOf(ans.pick) };
  if (ans.banish) return { t: 'lv', a: 'banish', i: choices.indexOf(ans.banish) };
  return { t: 'lv', a: ans.action === 'reroll' ? 'reroll' : 'skip' };
}
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** スピードアタックの画面とのやりとり。答えた時点を、フレームとフレームの間の出来事として記録する。 */
function speedHooks(sp: SpeedRun): GameHooks {
  return {
    levelUp: (choices, info) =>
      showLevelUp(deps, choices, info).then((ans) => {
        sp.rec.event(lvEvent(choices, ans));
        return ans;
      }),
    chest: (items, coins) => showChest(deps, items, coins).then(() => sp.rec.event({ t: 'chest' })),
    pause: (owned, stats) =>
      showPause(deps, owned, stats).then((a) => {
        // 一時停止中に変えた感度と上下反転も、リプレイに残す
        const s = { sens: save.settings.sens, invertY: save.settings.invertY };
        sp.save.settings = { ...sp.save.settings, ...s };
        sp.rec.event({ t: 'resume', a, s });
        return a;
      }),
    stageClear: (carry) => {
      const choices = speedStageChoices(carry.visited);
      log('screen', { name: 'next', mode: 'speed', stageNo: carry.stageNo, choices: choices.map((c) => c.id) });
      swap(
        showNextStage(deps, { cleared: carry.stageNo - 1, level: carry.level, time: carry.time, kills: carry.run.kills, choices }, (s) => {
          sp.rec.event({ t: 'next', stage: s.id });
          void nextSpeedStage(sp, s.id, carry);
        }, () => {
          sp.rec.event({ t: 'quitNext' });
          swap(null);
          sp.game?.leaveAfterClear();
        }),
      );
    },
    result: (r) => speedResult(sp, r),
    quit: toTitle,
  };
}

async function startSpeedRun(motion: Motion, weapon: WeaponDef, stageId: StageId): Promise<void> {
  if (starting) return;
  starting = true;
  log('screen', { name: 'game', mode: 'speed', weapon: weapon.id, stage: stageId });
  swap(null);
  closeEditor();
  endGame();
  endSpeed();
  const loading = h('div', { class: 'screen loading' }, 'ランキングに登録中…');
  ui.appendChild(loading);
  input.requestLock();
  let ticket: Ticket | null = null;
  let offline = '';
  try {
    ticket = await startRun();
  } catch (e) {
    offline = errorText(e);
    log('speed.offline', {}, { reason: offline });
  }
  const seed = ticket?.seed ?? (Math.random() * 0x100000000) >>> 0;
  const settings = { sens: save.settings.sens, invertY: save.settings.invertY };
  const cfg: SpeedCfg = { weaponId: weapon.id, motion, settings };
  const sp: SpeedRun = { ticket, offline, rec: new Recorder(), input: new FrameInput(input), cfg, save: speedSave(save, settings), seed, stage: stageId, game: null, done: false, left: false, hiddenAt: 0, hiddenMs: 0 };
  speed = sp;
  seedRnd(seed);
  loading.textContent = `${STAGES.find((s) => s.id === stageId)?.name ?? ''}へ移動中…`;
  try {
    game = sp.game = await createSpeedStage(deps4(), sp.input, speedHooks(sp), cfg, sp.save, stageId, null);
    (window as unknown as { __game: Game }).__game = game;
    log('speed.start', { runId: ticket?.runId ?? null, ver: GAME_VER, weapon: weapon.id, stage: stageId }, { ranked: !!ticket });
    if (!ticket) game.hud.toast(`ランキング対象外: ${offline}`, 'warn');
  } catch (e) {
    log('exception.start', { message: String(e) }, { stack: (e as Error).stack ?? null });
    loading.textContent = `開始できなかった: ${String(e)}`;
    starting = false;
    return;
  }
  loading.remove();
  starting = false;
}

async function nextSpeedStage(sp: SpeedRun, stageId: StageId, carry: Carry): Promise<void> {
  if (starting) return;
  starting = true;
  swap(null);
  const loading = h('div', { class: 'screen loading' }, `${carry.stageNo} 面: ${STAGES.find((s) => s.id === stageId)?.name ?? ''}へ移動中…`);
  ui.appendChild(loading);
  endGame();
  sp.game = null;
  try {
    game = sp.game = await createSpeedStage(deps4(), sp.input, speedHooks(sp), sp.cfg, sp.save, stageId, carry);
    (window as unknown as { __game: Game }).__game = game;
  } catch (e) {
    log('exception.start', { message: String(e) }, { stack: (e as Error).stack ?? null });
    loading.textContent = `開始できなかった: ${String(e)}`;
    starting = false;
    return;
  }
  loading.remove();
  starting = false;
}

/** 結果が出た: 3 面クリアなら、記録とリプレイをランキングへ送る。 */
function speedResult(sp: SpeedRun, r: import('./game/game').ResultData): void {
  const g = sp.game;
  const finalHash = g ? stateHash(g) : '00000000';
  sp.done = true;
  const replay: Replay = {
    v: 1, ver: GAME_VER, seed: sp.seed, mode: 'speed', runId: sp.ticket?.runId ?? 'offline', stage: sp.stage, weapon: sp.cfg.weaponId, motion: sp.cfg.motion, settings: sp.cfg.settings,
    name: playerName() || '名無しのノリコ', ua: navigator.userAgent, frames: sp.rec.frames.slice(), events: sp.rec.events.slice(), checks: sp.rec.checks.slice(),
    result: { timeMs: Math.round(r.time * 1000), level: r.level, kills: r.run.kills, route: r.route.map((s) => s.id), finalHash },
  };
  unseedRnd();
  if (new URLSearchParams(location.search).has('debug')) (window as unknown as { __lastSpeedReplay: Replay }).__lastSpeedReplay = replay;
  const msg = h('div', { class: 'speed-msg', role: 'status' });
  const panel = h('div', { class: 'speed-result' }, h('div', { class: 'speed-time' }, `⏱️ ${fmtMs(replay.result!.timeMs)}`), msg, h('button', { class: 'btn', type: 'button', onclick: () => toRanking(toTitle) }, '🏆 ランキングを見る'));
  swap(
    showResult(deps, r, () => {
      const w = WEAPONS.find((x) => x.id === sp.cfg.weaponId) ?? WEAPONS[0];
      void startSpeedRun(sp.cfg.motion, w, sp.stage);
    }, toTitle, panel),
  );
  log('speed.result', { runId: replay.runId, clear: r.clear, stages: r.stagesCleared }, { timeMs: replay.result!.timeMs, frames: replay.frames.length, realMs: sp.rec.realMs(), finalHash, left: sp.left });
  if (!(r.clear && r.stagesCleared >= 3)) {
    msg.textContent = '3 面クリアした記録だけが、ランキングに載ります。';
    return;
  }
  if (!sp.ticket) {
    msg.textContent = `ランキング対象外（${sp.offline}）`;
    return;
  }
  if (sp.left) {
    msg.textContent = 'ゲームの途中で画面を離れたため、ランキング対象外です。';
    return;
  }
  msg.textContent = 'ランキングに送っています…';
  void (async () => {
    try {
      const gz = await compressReplay(replay);
      const res = await finishRun(sp.ticket!, replay.name, { timeMs: replay.result!.timeMs, realMs: sp.rec.realMs(), frames: replay.frames.length, level: r.level, kills: r.run.kills, weapon: sp.cfg.weaponId, route: replay.result!.route, finalHash }, gz);
      const k = res.ranks;
      msg.textContent = `ランキングに載りました！　今日 ${k.day ?? '-'} 位 ／ 今週 ${k.week ?? '-'} 位 ／ 今月 ${k.month ?? '-'} 位 ／ 全期間 ${k.all ?? '-'} 位`;
      msg.classList.add('ok');
    } catch (e) {
      msg.textContent = errorText(e);
      msg.classList.add('ng');
      log('speed.submit.error', { runId: replay.runId }, { error: String(e) });
    }
  })();
}

// ================================================================ ランキングとリプレイ
function toRanking(back: () => void): void {
  log('screen', { name: 'ranking' });
  closeEditor();
  endGame();
  endSpeed();
  const isAdmin = !!adminKey();
  swap(
    showRanking(deps, {
      onReplay: (row) => void openReplay(row.id, () => toRanking(back)),
      onBack: back,
      admin: isAdmin ? { verifyAll: (say) => verifyAll(say) } : undefined,
    }),
  );
}

/** 別の版で遊ばれた記録は、その版のゲーム（v/<版>/）で開く。 */
async function openInArchive(ver: string, id: string): Promise<boolean> {
  const root = location.pathname.replace(/\/v\/[^/]+\/.*$/, '/').replace(/[^/]*$/, '');
  const url = `${root}v/${encodeURIComponent(ver)}/`;
  try {
    const res = await fetch(`${url}index.html`, { method: 'HEAD' });
    if (!res.ok) return false;
  } catch {
    return false;
  }
  location.href = `${url}?replay=${encodeURIComponent(id)}`;
  return true;
}

async function loadReplay(id: string): Promise<{ r: Replay; info: Awaited<ReturnType<typeof runInfo>> }> {
  const info = await runInfo(id);
  const r = await decompressReplay(await fetchReplay(id));
  if (r.runId !== id || r.ver !== info.ver) throw new Error('リプレイの中身が記録と合いません');
  return { r, info };
}

/** 記録した実時間の合計（送ったときと同じ足し方）。 */
function replayRealMs(r: Replay): number {
  let s = 0;
  for (const f of r.frames) s += f.dt;
  return Math.round(s * 1000);
}

/** 再生の結果を、サーバーの記録（指紋・フレーム数・実時間）と比べて送る。 */
async function report(id: string, r: Replay, info: Awaited<ReturnType<typeof runInfo>>, o: ReplayOutcome, asAdmin: boolean): Promise<boolean> {
  const realMs = replayRealMs(r);
  const ok = o.ok && r.frames.length === info.frames && Math.abs(realMs - info.real_ms) <= 2 && o.finalHash === info.final_hash;
  try {
    await reportVerify(id, { ok, hash: o.finalHash ?? '', frames: r.frames.length, realMs }, asAdmin);
  } catch (e) {
    log('replay.report.error', { id }, { error: String(e) });
  }
  return ok;
}

async function openReplay(id: string, back: () => void): Promise<void> {
  swap(null);
  closeEditor();
  endGame();
  endSpeed();
  replayer?.stop();
  const loading = h('div', { class: 'screen loading' }, 'リプレイを読み込み中…');
  ui.appendChild(loading);
  let data: Awaited<ReturnType<typeof loadReplay>>;
  try {
    const info = await runInfo(id);
    if (info.ver !== GAME_VER) {
      loading.textContent = '別の版のゲームで開いています…';
      if (await openInArchive(info.ver, id)) return;
      loading.textContent = 'この記録は古い版のゲームで遊ばれたため、いまの版では再生できません。';
      setTimeout(() => {
        loading.remove();
        back();
      }, 2500);
      return;
    }
    data = await loadReplay(id);
  } catch (e) {
    loading.textContent = `リプレイを開けませんでした: ${e instanceof Error ? e.message : String(e)}`;
    setTimeout(() => {
      loading.remove();
      back();
    }, 2500);
    return;
  }
  loading.remove();
  const p = new ReplayPlayer({ ...deps4(), save }, data.r, false);
  replayer = p;
  const bar = showReplayBar(ui, { name: data.info.name, timeMs: data.info.time_ms, ver: data.info.ver }, {
    setSpeed: (n) => (p.speed = n),
    togglePause: () => (p.paused = !p.paused),
    exit: () => p.stop(),
  });
  log('replay.open', { id }, { frames: data.r.frames.length, events: data.r.events.length });
  const o = await p.run((pp) => bar.update(pp.f, pp.total));
  if (o.reason !== 'stopped') {
    const ok = await report(id, data.r, data.info, o, false);
    bar.end({ ...o, ok }, '');
    await new Promise((r) => setTimeout(r, 4000));
  }
  p.dispose();
  if (replayer === p) replayer = null;
  bar.remove();
  back();
}

/** 管理者: 未検証の記録を、描かずに最速で再生して検証する。 */
async function verifyAll(say: (t: string) => void): Promise<void> {
  let list: Awaited<ReturnType<typeof adminPending>>['list'];
  try {
    list = (await adminPending()).list.filter((x) => x.ver === GAME_VER);
  } catch (e) {
    say(errorText(e));
    return;
  }
  if (!list.length) {
    say('この版で検証を待っている記録はありません。');
    return;
  }
  let okN = 0;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    say(`${i + 1} / ${list.length}　${it.name}（${fmtMs(it.time_ms)}）を検証中…`);
    const cover = showVerifyCover(ui, `${it.name} のリプレイ`);
    try {
      const d = await loadReplay(it.id);
      const p = new ReplayPlayer({ ...deps4(), save }, d.r, true);
      const timer = setInterval(() => cover.set(`${it.name} のリプレイ　${Math.floor((p.f / Math.max(1, p.total)) * 100)}%`), 300);
      const o = await p.run();
      clearInterval(timer);
      p.dispose();
      if (await report(it.id, d.r, d.info, o, true)) okN++;
    } catch (e) {
      log('replay.verify.error', { id: it.id }, { error: String(e) });
    }
    cover.remove();
  }
  say(`検証が終わりました: ${list.length} 件中 ${okN} 件が記録どおり（ほかは却下）。`);
}

void boot();
