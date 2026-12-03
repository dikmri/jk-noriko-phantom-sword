/**
 * スピードアタックのランキングとリプレイの画面。
 */
import { STAGES, WEAPONS } from '../game/defs';
import { log } from '../log';
import { errorText, GAME_VER, Period, playerName, RankRow, rankings, setPlayerName } from '../net/api';
import type { ReplayOutcome } from '../net/replayPlayer';
import { button, clear, h } from './dom';
import type { UiDeps } from './screens';

/** ミリ秒を「分:秒.百分の一秒」にする。 */
export function fmtMs(ms: number): string {
  const t = Math.max(0, Math.round(ms / 10));
  const cs = t % 100;
  const s = Math.floor(t / 100) % 60;
  const m = Math.floor(t / 6000);
  return `${m}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

const PERIODS: [Period, string][] = [
  ['day', '今日'],
  ['week', '今週'],
  ['month', '今月'],
  ['all', '全期間'],
];

let nameSeq = 0;

/** 名前の入力欄（ランキングに出る名前）。入力するたびに保存する。 */
export function nameField(onChange?: (name: string) => void): HTMLElement {
  const id = `rank-name-${++nameSeq}`;
  const input = h('input', { id, name: 'rankName', type: 'text', maxlength: '12', autocomplete: 'nickname', enterkeyhint: 'done', 'aria-describedby': `${id}-hint`, value: playerName() }) as HTMLInputElement;
  input.spellcheck = false;
  input.addEventListener('input', () => {
    const v = input.value.trim().slice(0, 12);
    setPlayerName(v);
    onChange?.(v);
  });
  input.addEventListener('keydown', (e) => e.stopPropagation());
  return h('div', { class: 'rank-name' },
    h('label', { for: id }, 'ランキングに出る名前'),
    input,
    h('span', { id: `${id}-hint`, class: 'rank-name-hint' }, '12 文字まで。空のままだと「名無しのノリコ」になる'),
  );
}

/** ランキングの画面。 */
export function showRanking(d: UiDeps, o: { onReplay: (row: RankRow) => void; onBack: () => void; admin?: { verifyAll: (log: (t: string) => void) => Promise<void> } }): () => void {
  const el = h('div', { class: 'screen overlay ranking' });
  d.root.appendChild(el);
  let period: Period = 'week';
  let verifiedOnly = false;
  const tabs = h('div', { class: 'rank-tabs', role: 'tablist' });
  const tabBtns = PERIODS.map(([p, label]) => {
    const b = h('button', { class: 'rank-tab', type: 'button', role: 'tab', 'aria-selected': 'false' }, label) as HTMLButtonElement;
    b.addEventListener('click', () => {
      d.audio.ui('ok');
      period = p;
      void load();
    });
    tabs.appendChild(b);
    return { p, b };
  });
  const vid = 'rank-verified-only';
  const vbox = h('input', { type: 'checkbox', id: vid, name: 'verifiedOnly' }) as HTMLInputElement;
  vbox.addEventListener('change', () => {
    verifiedOnly = vbox.checked;
    void load();
  });
  const status = h('div', { class: 'rank-status', role: 'status' });
  const body = h('div', { class: 'rank-body' });
  const captionId = 'rank-caption';

  const load = async () => {
    for (const t of tabBtns) {
      t.b.classList.toggle('on', t.p === period);
      t.b.setAttribute('aria-selected', String(t.p === period));
    }
    status.textContent = '読み込み中…';
    clear(body);
    try {
      const r = await rankings(period, verifiedOnly);
      status.textContent = r.list.length ? '' : 'まだ記録がありません。最初の 1 人になろう！';
      if (r.list.length) body.appendChild(table(r.list, r.key));
      log('ui.ranking.load', { period, verifiedOnly }, { n: r.list.length });
    } catch (e) {
      status.textContent = errorText(e);
      log('ui.ranking.error', { period }, { error: String(e) });
    }
  };

  const table = (rows: RankRow[], key: string) => {
    const label = PERIODS.find(([p]) => p === period)![1];
    const tbody = h('tbody', null);
    for (const r of rows) {
      const w = WEAPONS.find((x) => x.id === r.weapon);
      const route = r.route.map((id) => STAGES.find((s) => s.id === id)?.emoji ?? '？').join('');
      const state = r.verified ? h('span', { class: 'rank-ok', title: 'リプレイを再生して、記録どおりになることを確かめた' }, '✔ 検証済み') : r.reports.ng > 0 ? h('span', { class: 'rank-ng', title: '再生した人から、記録と食い違うという報告がある' }, `⚠ 報告 ${r.reports.ng}`) : h('span', { class: 'rank-wait' }, '未検証');
      const canPlay = r.replay;
      const play = button(r.ver === GAME_VER ? '▶ 見る' : '▶ 見る（別の版）', `rank.replay`, () => o.onReplay(r), 'btn small');
      play.disabled = !canPlay;
      tbody.appendChild(
        h('tr', { class: `${r.mine ? 'mine' : ''}${r.rank <= 3 ? ` top${r.rank}` : ''}` },
          h('td', { class: 'rank-no' }, r.rank <= 3 ? ['🥇', '🥈', '🥉'][r.rank - 1] : String(r.rank)),
          h('th', { scope: 'row', class: 'rank-who' }, r.name),
          h('td', { class: 'rank-time' }, fmtMs(r.timeMs)),
          h('td', null, `Lv ${r.level}`),
          h('td', null, w ? `${w.emoji} ${w.name}` : r.weapon),
          h('td', { class: 'rank-route' }, route),
          h('td', null, new Date(r.at).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' })),
          h('td', null, state),
          h('td', null, play),
        ),
      );
    }
    return h('div', { class: 'rank-wrap', tabindex: '0', role: 'region', 'aria-labelledby': captionId },
      h('table', { class: 'rank-table' },
        h('caption', { id: captionId }, `${label}のランキング（${key === 'all' ? '全期間' : key}、上位 100 人）`),
        h('thead', null, h('tr', null, ...['順位', '名前', 'タイム', 'レベル', '武器', '回った順', '日付', '検証', 'リプレイ'].map((t) => h('th', { scope: 'col' }, t)))),
        tbody,
      ),
    );
  };

  const adminBox = o.admin ? h('div', { class: 'rank-admin' }) : null;
  if (adminBox && o.admin) {
    const logEl = h('div', { class: 'rank-admin-log', role: 'status' });
    const btn = button('🛡️ 未検証の記録を、まとめて再生して検証する', 'rank.admin.verifyAll', () => {
      btn.disabled = true;
      void o.admin!.verifyAll((t) => (logEl.textContent = t)).finally(() => {
        btn.disabled = false;
        void load();
      });
    }, 'btn');
    adminBox.append(btn, logEl);
  }

  el.append(
    h('div', { class: 'panel-title' }, '🏆 スピードアタック ランキング'),
    h('div', { class: 'panel-sub' }, '3 面クリアまでの、ゲーム内の時間を競う（レベルアップや面を選ぶ画面の時間は数えない）。1 人 1 つ、いちばん速い記録だけが載る。'),
    tabs,
    h('div', { class: 'rank-filter' }, vbox, h('label', { for: vid }, '検証済みの記録だけを表示する')),
    status,
    body,
    ...(adminBox ? [adminBox] : []),
    h('div', { class: 'panel-foot' }, button('◀ もどる', 'rank.back', o.onBack, 'btn ghost')),
  );
  void load();
  return () => el.remove();
}

/** リプレイを見ている間の操作の帯。 */
export function showReplayBar(root: HTMLElement, info: { name: string; timeMs: number; ver: string }, ctl: { setSpeed: (n: number) => void; togglePause: () => boolean; exit: () => void }): { update: (f: number, total: number) => void; end: (o: ReplayOutcome, note: string) => void; remove: () => void } {
  const bar = h('progress', { class: 'replay-progress', max: '1', value: '0', 'aria-label': 'リプレイの進み具合' }) as HTMLProgressElement;
  const state = h('div', { class: 'replay-state', role: 'status' }, '再生中');
  const speeds = h('div', { class: 'replay-speeds' });
  const btns = [1, 2, 4, 8].map((n) => {
    const b = button(`×${n}`, `replay.speed${n}`, () => {
      ctl.setSpeed(n);
      for (const x of btns) x.classList.toggle('on', x === b);
    }, `btn small${n === 1 ? ' on' : ''}`);
    speeds.appendChild(b);
    return b;
  });
  const pause = button('⏸ 一時停止', 'replay.pause', () => {
    pause.textContent = ctl.togglePause() ? '▶ 再開' : '⏸ 一時停止';
  }, 'btn small');
  const el = h('div', { class: 'replay-bar' },
    h('div', { class: 'replay-title' }, `📼 ${info.name} のリプレイ　記録 ${fmtMs(info.timeMs)}`),
    bar,
    h('div', { class: 'replay-row' }, speeds, pause, state, button('やめる', 'replay.exit', ctl.exit, 'btn small ghost')),
  );
  root.appendChild(el);
  return {
    update: (f, total) => {
      bar.value = total ? f / total : 0;
    },
    end: (o, note) => {
      bar.value = 1;
      state.textContent = o.ok ? `✔ 記録どおりに再生できた${note}` : `✖ 記録と食い違った（${o.reason ?? '?'}、${o.atFrame ?? '?'} フレーム目）${note}`;
      state.className = `replay-state ${o.ok ? 'ok' : 'ng'}`;
    },
    remove: () => el.remove(),
  };
}

/** 検証している間の覆い（描かずに最速で再生するので、画面は止まって見える）。 */
export function showVerifyCover(root: HTMLElement, text: string): { set: (t: string) => void; remove: () => void } {
  const t = h('div', { class: 'verify-text', role: 'status' }, text);
  const el = h('div', { class: 'screen overlay verify-cover' }, h('div', { class: 'panel-title' }, '🔍 リプレイを検証中'), t);
  root.appendChild(el);
  return { set: (s) => (t.textContent = s), remove: () => el.remove() };
}
