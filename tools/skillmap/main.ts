/**
 * スキル相性図（開発用ツール）。開発サーバーで /tools/skillmap/ を開く。
 * ゲームの定義（defs.ts）と計算式（rules.ts・synergy.ts）をそのまま読み込み、
 * 左の設定（武器・強化・アイテムなど）から、AD・AP・衝撃力とスキルごとの倍率を計算して図にする。
 * 本番のビルド（index.html だけが入口）には入らない。
 */
import { COMBOS, DMG_KINDS, enemyHpScale, ITEM_MAP, ITEM_SLOTS, ITEMS, SHOP, SKILL_MAP, SKILLS, STAT_LINKS, WEAPONS } from '../../src/game/defs';
import type { DmgKind, ItemDef, ShopLevels, SkillDef, SkillTag, Stats } from '../../src/game/defs';
import { adOf, computeStats, IMPACT, impactScale, itemPow, skillScale, weaponTrain } from '../../src/game/rules';
import type { Owned } from '../../src/game/rules';
import { itemLinks, itemsForSkill, synergyLinks } from '../../src/game/synergy';
import { log } from '../../src/log';

// ====================================================================== 設定
interface Cfg {
  weapon: string;
  weaponLv: number;
  /** 強化のレベル（id → 0..max） */
  pas: Record<string, number>;
  items: string[];
  /** アイテムの★（全部同じ） */
  star: number;
  /** 衝撃（巻き込み・たたきつけ・物・落下）で倒した数 */
  kills: number;
  /** 経過時間（分） */
  minutes: number;
  /** 購買部の強化を最大にする（スピードアタックと同じ） */
  shopMax: boolean;
}

/** 操作パネルに出す、ダメージに関わる強化 */
const PAS_IDS = ['kintore', 'udetate', 'mahou', 'hizageri', 'atsuzoko', 'omoi', 'anki', 'kiai', 'megane', 'kakemochi'].filter((id) => SKILL_MAP[id]);

/** ダメージに関わるアイテムの能力値。どれかを持つアイテムと、てこの原理・爆風実験を一覧に出す */
const IMP_KEYS = ['imp', 'impMul', 'impactMul', 'slamMul', 'knockback', 'weaponMass'];
const AP_KEYS = ['ap', 'apMul', 'magicPen'];
const AD_KEYS = ['ad', 'armorPen', 'adMul'];
const ALL_KEYS = ['power', 'skillMul', 'crit', 'critDmg'];
const SHARE_ITEMS = ['teko', 'bakufuu'];

type ItemGroup = 'imp' | 'ap' | 'ad' | 'all';
const GROUP_NAME: Record<ItemGroup, string> = { ad: 'AD を伸ばす', ap: 'AP を伸ばす', imp: '衝撃力を伸ばす', all: 'どれにも効く' };

function itemGroup(it: ItemDef): ItemGroup | null {
  if (SHARE_ITEMS.includes(it.id)) return 'imp';
  const keys = Object.keys(it.stats ?? {});
  if (keys.some((k) => IMP_KEYS.includes(k))) return 'imp';
  if (keys.some((k) => AP_KEYS.includes(k))) return 'ap';
  if (keys.some((k) => AD_KEYS.includes(k))) return 'ad';
  if (keys.some((k) => ALL_KEYS.includes(k))) return 'all';
  return null;
}
const DMG_ITEMS = ITEMS.filter((it) => itemGroup(it) !== null);

const BASE: Cfg = { weapon: WEAPONS[0].id, weaponLv: 0, pas: {}, items: [], star: 1, kills: 0, minutes: 10, shopMax: true };

interface Preset {
  id: string;
  name: string;
  desc: string;
  cfg: Partial<Cfg>;
}

const PRESETS: Preset[] = [
  { id: 'none', name: '何もなし', desc: '始めたときの状態', cfg: {} },
  {
    id: 'ad',
    name: 'AD 型',
    desc: '棒を鍛えて、AD のアイテムで固める',
    cfg: { weapon: 'bat', weaponLv: 20, pas: { kintore: 5, udetate: 5, kiai: 5, megane: 3 }, items: ['nailbat', 'noko', 'cutter', 'senpuki', 'hachimaki', 'kandenchi'], kills: 200 },
  },
  {
    id: 'ap',
    name: 'AP 型',
    desc: '魔法少女ごっこと AP のアイテムで固める',
    cfg: { weapon: 'stick', weaponLv: 8, pas: { kintore: 5, mahou: 5, anki: 5 }, items: ['sankosho', 'kakuboushi', 'crystal', 'stick', 'kakigori', 'lupe'], kills: 200 },
  },
  {
    id: 'imp',
    name: '衝撃型',
    desc: '吹き飛ばす力と棒の重さを上げ、巻き込みで倒し続ける',
    cfg: { weapon: 'pipe', weaponLv: 10, pas: { hizageri: 5, atsuzoko: 5, omoi: 5, kintore: 3 }, items: ['houngan', 'butsuri', 'getta', 'sori', 'leadbag', 'kabedon'], kills: 1200 },
  },
  {
    id: 'adimp',
    name: 'AD＋衝撃',
    desc: 'てこの原理で、AD を衝撃力にも回す',
    cfg: { weapon: 'bat', weaponLv: 20, pas: { udetate: 5, kintore: 5, atsuzoko: 5, omoi: 5 }, items: ['teko', 'nailbat', 'noko', 'getta', 'leadbag', 'hachimaki'], kills: 800 },
  },
  {
    id: 'apimp',
    name: 'AP＋衝撃',
    desc: '爆風実験で、AP を衝撃力にも回す',
    cfg: { weapon: 'stick', weaponLv: 8, pas: { mahou: 5, kintore: 5, hizageri: 5, atsuzoko: 3 }, items: ['bakufuu', 'sankosho', 'kakuboushi', 'getta', 'houngan', 'kakigori'], kills: 800 },
  },
];

const STORE_KEY = 'jknoriko.skillmap';

function loadCfg(): Cfg {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (raw) return sanitize({ ...BASE, ...(JSON.parse(raw) as Partial<Cfg>) });
  } catch {
    /* 保存できない環境ではそのまま */
  }
  return { ...BASE, pas: {} };
}

function saveCfg(): void {
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(cfg));
  } catch {
    /* 保存できなくても続ける */
  }
}

/** 定義に無い id（名前を変えた・消したもの）を落とす */
function sanitize(c: Cfg): Cfg {
  const pas: Record<string, number> = {};
  for (const [id, lv] of Object.entries(c.pas ?? {})) if (SKILL_MAP[id]) pas[id] = Math.max(0, Math.min(SKILL_MAP[id].max, Math.round(lv)));
  const items = (c.items ?? []).filter((id) => ITEM_MAP[id]).slice(0, ITEM_SLOTS);
  const weapon = WEAPONS.some((w) => w.id === c.weapon) ? c.weapon : WEAPONS[0].id;
  return { ...c, pas, items, weapon };
}

let cfg = loadCfg();

// ====================================================================== 計算
interface Calc {
  st: Stats;
  /** 武器の AD（武器の威力 × 鍛えた段階） */
  wp: number;
  ad: number;
  ap: number;
  imp: number;
  /** 会心の期待値（スキルの直接の当たりに掛かる） */
  critF: number;
  parts: {
    ad: [string, number][];
    ap: [string, number][];
    imp: [string, number][];
  };
}

function shopLevels(max: boolean): ShopLevels {
  return Object.fromEntries(SHOP.map((s) => [s.id, max ? s.max : 0])) as unknown as ShopLevels;
}

function calc(c: Cfg): Calc {
  const owned: Owned[] = Object.entries(c.pas)
    .filter(([, l]) => l > 0)
    .map(([id, level]) => ({ id, level }));
  const itemLv = Object.fromEntries(c.items.map((id) => [id, c.star]));
  const st = computeStats(owned, shopLevels(c.shopMax), c.items, itemLv);
  const w = WEAPONS.find((x) => x.id === c.weapon) ?? WEAPONS[0];
  const wp = w.damage * weaponTrain(c.weaponLv).dmg;
  const ad = adOf(wp, st);
  const ap = st.ap;
  // アイテムの効果の強さ（game.ts の ip と同じ: ★と部活の掛け持ち）
  const ip = (id: string) => (c.items.includes(id) ? itemPow(c.star) * (1 + 0.06 * (c.pas.kakemochi ?? 0)) : 0);
  const knockPart = IMPACT.knock * Math.max(0, st.knockback - 1) * st.impMul;
  const massPart = IMPACT.mass * Math.max(0, st.weaponMass - 1) * st.impMul;
  const killPart = c.kills * IMPACT.perKill * st.impMul;
  const adPart = IMPACT.adShare * ad * ip('teko');
  const apPart = IMPACT.apShare * ap * ip('bakufuu');
  const imp = st.imp + killPart + adPart + apPart;
  const directPart = Math.max(0, st.imp - knockPart - massPart);
  const mahou = 12 * (c.pas.mahou ?? 0) * st.apMul;
  const udetate = 6 * (c.pas.udetate ?? 0);
  return {
    st,
    wp,
    ad,
    ap,
    imp,
    critF: 1 + Math.min(1, st.crit) * (st.critDmg - 1),
    parts: {
      ad: [
        [`${w.emoji} ${w.name}の AD`, w.damage],
        [`棒を鍛えた分（Lv ${c.weaponLv}）`, wp - w.damage],
        ['腕立て伏せ', udetate],
        ['アイテム', st.ad - udetate],
        ['AD の倍率（グローブ・朝練）の分', ad - wp - st.ad],
      ],
      ap: [
        ['魔法少女ごっこ', mahou],
        ['アイテム', ap - mahou],
      ],
      imp: [
        ['強化とアイテム', directPart],
        ['吹き飛ばす力から', knockPart],
        ['棒の重さから', massPart],
        [`衝撃で倒した分（${c.kills} 体）`, killPart],
        ['てこの原理（AD から）', adPart],
        ['爆風実験（AP から）', apPart],
      ],
    },
  };
}

/** スキル 1 つの倍率（何も持っていないときを 1 とする） */
function skillMult(s: SkillDef, k: Calc): number {
  const d = s.dmg;
  if (!d) return 1;
  const base = k.st.power * k.st.skillMul * (d.mul ?? 1) * k.critF;
  if (d.kind === 'impact') return base * k.st.impactMul * impactScale(k.imp);
  if (d.kind === 'true') return base;
  return base * skillScale(d, k.ad, k.ap);
}

type ColId = 'weapon' | 'phys' | 'magic' | 'true' | 'impact' | 'chain' | 'slam';
interface ColDef {
  id: ColId;
  name: string;
  short: string;
  color: string;
}
const COLS: ColDef[] = [
  { id: 'weapon', name: '棒の攻撃', short: '棒', color: '#d8d2c4' },
  { id: 'phys', name: '物理スキル', short: '物理', color: DMG_KINDS.phys.color },
  { id: 'magic', name: '魔法スキル', short: '魔法', color: DMG_KINDS.magic.color },
  { id: 'true', name: 'トゥルースキル', short: 'トゥルー', color: DMG_KINDS.true.color },
  { id: 'impact', name: '衝撃スキル', short: '衝撃', color: DMG_KINDS.impact.color },
  { id: 'chain', name: '巻き込み・物・落下', short: '巻き込み', color: '#6fd3b8' },
  { id: 'slam', name: 'たたきつけ', short: 'たたきつけ', color: '#6fb6ff' },
];

const ACTIVES = SKILLS.filter((s) => s.kind === 'active');
const PASSIVES = SKILLS.filter((s) => s.kind === 'passive');
const ofKind = (k: DmgKind) => ACTIVES.filter((s) => s.dmg?.kind === k);

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 1;
}

/** 列ごとの倍率（スキルの列は、その種類のスキルの平均） */
function colMults(k: Calc, c: Cfg): Record<ColId, number> {
  const w = WEAPONS.find((x) => x.id === c.weapon) ?? WEAPONS[0];
  const chain = k.st.impactMul * impactScale(k.imp);
  return {
    weapon: (k.ad / w.damage) * k.st.power * k.critF,
    phys: mean(ofKind('phys').map((s) => skillMult(s, k))),
    magic: mean(ofKind('magic').map((s) => skillMult(s, k))),
    true: mean(ofKind('true').map((s) => skillMult(s, k))),
    impact: mean(ofKind('impact').map((s) => skillMult(s, k))),
    chain,
    slam: chain * k.st.slamMul,
  };
}

// ====================================================================== 小さな道具
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}
const fx = (v: number) => `×${v >= 10 ? v.toFixed(1) : v.toFixed(2)}`;
const TAG_NAME: Record<SkillTag, string> = { amount: '数', area: '範囲', knock: '吹き飛ばし', swing: '振ると発動', launch: '打ち上げ' };

function kindColor(k: DmgKind | undefined): string {
  return k ? DMG_KINDS[k].color : '#8c96a3';
}

function ratioText(s: SkillDef): string {
  const d = s.dmg;
  if (!d) return 'ダメージなし';
  const p: string[] = [];
  if (d.ad) p.push(`AD ${Math.round(d.ad * 100)}%`);
  if (d.ap) p.push(`AP ${Math.round(d.ap * 100)}%`);
  if (d.kind === 'impact') p.push('衝撃力 100%');
  if (d.kind === 'true') p.push('防御で減らない');
  if (d.dot) p.push(d.dot === 'bleed' ? '出血' : d.dot === 'burn' ? '燃焼' : '毒');
  return `${DMG_KINDS[d.kind].name}・${p.join('・')}`;
}

// ====================================================================== 操作パネル
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function syncRange(r: HTMLInputElement, text: string): void {
  // スライダーの塗り（WebKit は塗りの疑似要素が無いので、値を CSS 変数へ渡す）
  r.style.setProperty('--attr-min', r.min || '0');
  r.style.setProperty('--attr-max', r.max || '100');
  r.style.setProperty('--control-value', r.value);
  r.setAttribute('aria-valuetext', text);
}

function rangeRow(key: string, label: string, min: number, max: number, step: number, value: number, fmt: (v: number) => string, hint = ''): string {
  const id = `r-${key}`;
  return `<div class="row">
    <div class="row-head"><label for="${id}">${esc(label)}</label><output for="${id}" id="o-${key}">${esc(fmt(value))}</output></div>
    <input type="range" id="${id}" data-key="${key}" min="${min}" max="${max}" step="${step}" value="${value}" />
    ${hint ? `<p class="hint">${esc(hint)}</p>` : ''}
  </div>`;
}

const FMT: Record<string, (v: number) => string> = {
  weaponLv: (v) => `Lv ${v}`,
  kills: (v) => `${v} 体`,
  minutes: (v) => `${v} 分`,
  star: (v) => `★${v}`,
};

function renderControls(): void {
  const el = $('controls');
  const presets = PRESETS.map((p) => `<button type="button" class="preset" data-preset="${p.id}" title="${esc(p.desc)}">${esc(p.name)}</button>`).join('');
  const weapons = WEAPONS.map((w) => `<option value="${w.id}">${esc(`${w.emoji} ${w.name}（AD ${w.damage}・重さ ${w.mass}）`)}</option>`).join('');
  const pas = PAS_IDS.map((id) => {
    const s = SKILL_MAP[id];
    return rangeRow(`p-${id}`, `${s.emoji} ${s.name}`, 0, s.max, 1, cfg.pas[id] ?? 0, (v) => `Lv ${v}`, s.up);
  }).join('');
  const groups = (['ad', 'ap', 'imp', 'all'] as ItemGroup[])
    .map((g) => {
      const chips = DMG_ITEMS.filter((it) => itemGroup(it) === g)
        .map((it) => `<label class="chip" title="${esc(it.desc)}"><input type="checkbox" data-item="${it.id}" /><span>${it.emoji} ${esc(it.name)}</span></label>`)
        .join('');
      return `<fieldset class="items"><legend>${GROUP_NAME[g]}</legend><div class="chips">${chips}</div></fieldset>`;
    })
    .join('');
  el.innerHTML = `
    <div class="ctl-block">
      <h2 class="ctl-title">育て方の例</h2>
      <div class="presets">${presets}</div>
    </div>
    <div class="ctl-block">
      <h2 class="ctl-title">武器と成長</h2>
      <div class="row"><div class="row-head"><label for="weapon">武器</label></div><select id="weapon">${weapons}</select></div>
      ${rangeRow('weaponLv', '棒を鍛えた段階', 0, 40, 1, cfg.weaponLv, FMT.weaponLv, '1 段ごとに武器の AD +10%')}
      ${rangeRow('kills', '衝撃で倒した数', 0, 2000, 50, cfg.kills, FMT.kills, `1 体ごとに衝撃力 +${IMPACT.perKill}`)}
      ${rangeRow('minutes', '経過時間', 0, 20, 1, cfg.minutes, FMT.minutes, '敵の体力の倍率に使う')}
      <label class="check"><input type="checkbox" id="shopMax" /> 購買部の強化を最大にする（スピードアタック）</label>
    </div>
    <div class="ctl-block">
      <h2 class="ctl-title">強化</h2>
      ${pas}
    </div>
    <div class="ctl-block">
      <h2 class="ctl-title">アイテム <span class="count" id="item-count"></span></h2>
      ${rangeRow('star', 'アイテムの★（全部）', 1, 5, 1, cfg.star, FMT.star)}
      ${groups}
      <p class="hint" id="item-msg" role="status"></p>
    </div>`;
  syncControls();
}

/** 設定の値を操作パネルへ書き戻す（プリセットを選んだときなど） */
function syncControls(): void {
  ($('weapon') as HTMLSelectElement).value = cfg.weapon;
  ($('shopMax') as HTMLInputElement).checked = cfg.shopMax;
  const set = (key: string, v: number) => {
    const r = document.getElementById(`r-${key}`) as HTMLInputElement | null;
    if (!r) return;
    r.value = String(v);
    const text = key.startsWith('p-') ? `Lv ${v}` : (FMT[key]?.(v) ?? String(v));
    ($(`o-${key}`) as HTMLOutputElement).textContent = text;
    syncRange(r, text);
  };
  set('weaponLv', cfg.weaponLv);
  set('kills', cfg.kills);
  set('minutes', cfg.minutes);
  set('star', cfg.star);
  for (const id of PAS_IDS) set(`p-${id}`, cfg.pas[id] ?? 0);
  for (const cb of document.querySelectorAll<HTMLInputElement>('input[data-item]')) cb.checked = cfg.items.includes(cb.dataset.item!);
  $('item-count').textContent = `${cfg.items.length} / ${ITEM_SLOTS}`;
}

function applyKey(key: string, v: number): void {
  if (key.startsWith('p-')) cfg.pas[key.slice(2)] = v;
  else if (key === 'weaponLv' || key === 'kills' || key === 'minutes' || key === 'star') cfg[key] = v;
}

function bindControls(): void {
  const el = $('controls');
  el.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.type !== 'range' || !t.dataset.key) return;
    const v = Number(t.value);
    applyKey(t.dataset.key, v);
    const text = t.dataset.key.startsWith('p-') ? `Lv ${v}` : (FMT[t.dataset.key]?.(v) ?? String(v));
    ($(`o-${t.dataset.key}`) as HTMLOutputElement).textContent = text;
    syncRange(t, text);
    update();
  });
  el.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t instanceof HTMLInputElement && t.type === 'range' && t.dataset.key) {
      log('skillmap.input', { control: t.dataset.key, value: Number(t.value) }, summary());
      saveCfg();
    } else if (t.id === 'weapon') {
      cfg.weapon = t.value;
      update();
      log('skillmap.input', { control: 'weapon', value: t.value }, summary());
      saveCfg();
    } else if (t.id === 'shopMax') {
      cfg.shopMax = (t as HTMLInputElement).checked;
      update();
      log('skillmap.input', { control: 'shopMax', value: cfg.shopMax }, summary());
      saveCfg();
    } else if (t instanceof HTMLInputElement && t.dataset.item) {
      const id = t.dataset.item;
      const msg = $('item-msg');
      if (t.checked && cfg.items.length >= ITEM_SLOTS) {
        t.checked = false;
        msg.textContent = `アイテムは ${ITEM_SLOTS} 個までです。どれかを外してください。`;
        log('skillmap.item', { id, on: true }, { refused: 'full', count: cfg.items.length });
        return;
      }
      msg.textContent = '';
      cfg.items = t.checked ? [...cfg.items, id] : cfg.items.filter((x) => x !== id);
      $('item-count').textContent = `${cfg.items.length} / ${ITEM_SLOTS}`;
      update();
      log('skillmap.item', { id, on: t.checked }, { count: cfg.items.length, ...summary() });
      saveCfg();
    }
  });
  el.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-preset]');
    if (!b) return;
    const p = PRESETS.find((x) => x.id === b.dataset.preset);
    if (!p) return;
    const missing = (p.cfg.items ?? []).filter((id) => !ITEM_MAP[id]);
    cfg = sanitize({ ...BASE, minutes: cfg.minutes, ...p.cfg, pas: { ...(p.cfg.pas ?? {}) }, items: [...(p.cfg.items ?? [])] });
    syncControls();
    for (const x of document.querySelectorAll('.preset')) x.classList.toggle('on', x === b);
    update();
    log('skillmap.preset', { id: p.id }, { ...summary(), missing });
    saveCfg();
  });
}

// ====================================================================== 1. 三つの攻撃力
let cur: Calc = calc(cfg);
let cols: Record<ColId, number> = colMults(cur, cfg);
let mults = new Map<string, number>();

function summary(): Record<string, number | string> {
  const best = COLS.slice(1).reduce((a, b) => (cols[b.id] > cols[a.id] ? b : a));
  return { ad: Math.round(cur.ad), ap: Math.round(cur.ap), imp: Math.round(cur.imp), best: best.short, bestMul: Math.round(cols[best.id] * 100) / 100 };
}

function renderPowers(): void {
  const cards: { key: 'ad' | 'ap' | 'imp'; name: string; sub: string; color: string; value: number }[] = [
    { key: 'ad', name: 'AD', sub: '物理攻撃力', color: DMG_KINDS.phys.color, value: cur.ad },
    { key: 'ap', name: 'AP', sub: '魔法攻撃力', color: DMG_KINDS.magic.color, value: cur.ap },
    { key: 'imp', name: '衝撃力', sub: '物理演算の攻撃力', color: DMG_KINDS.impact.color, value: cur.imp },
  ];
  const max = Math.max(100, ...cards.map((c) => c.value));
  const st = cur.st;
  $('powers').innerHTML =
    cards
      .map((c) => {
        const parts = cur.parts[c.key].filter(([, v]) => Math.abs(v) >= 0.5);
        const total = Math.max(1, parts.reduce((a, [, v]) => a + Math.max(0, v), 0));
        const seg = parts
          .map(([n, v], i) => `<span class="seg" style="--w:${(Math.max(0, v) / total) * 100}%;--o:${1 - i * 0.14}" title="${esc(n)} ${Math.round(v)}"></span>`)
          .join('');
        const list = parts.map(([n, v]) => `<li><span>${esc(n)}</span><b>${v >= 0 ? '+' : ''}${Math.round(v)}</b></li>`).join('');
        return `<article class="power" style="--c:${c.color}">
          <header><h3>${c.name}<small>${c.sub}</small></h3><p class="big">${Math.round(c.value)}</p></header>
          <div class="gauge" role="img" aria-label="${c.name} ${Math.round(c.value)}"><span style="--w:${(c.value / max) * 100}%"></span></div>
          <div class="stack" aria-hidden="true">${seg}</div>
          <ul class="parts">${list || '<li><span>まだありません</span><b>0</b></li>'}</ul>
        </article>`;
      })
      .join('') +
    `<article class="power mini">
      <h3>共通の倍率</h3>
      <ul class="parts">
        <li><span>威力（筋トレ・購買部など）</span><b>${fx(st.power)}</b></li>
        <li><span>スキルの威力</span><b>${fx(st.skillMul)}</b></li>
        <li><span>会心の期待値（${Math.round(Math.min(1, st.crit) * 100)}% ・×${st.critDmg.toFixed(2)}）</span><b>${fx(cur.critF)}</b></li>
        <li><span>衝撃ダメージの倍率</span><b>${fx(st.impactMul)}</b></li>
        <li><span>たたきつけの倍率</span><b>${fx(st.slamMul)}</b></li>
        <li><span>吹き飛ばす力 / 棒の重さ</span><b>${fx(st.knockback)} / ${fx(st.weaponMass)}</b></li>
      </ul>
    </article>`;
}

// ====================================================================== 2. 勢力図
const KIND_ORDER: (DmgKind | 'none')[] = ['phys', 'impact', 'true', 'magic', 'none'];
const KIND_LABEL: Record<DmgKind | 'none', string> = { phys: '物理', impact: '衝撃', true: 'トゥルー', magic: '魔法', none: 'その他' };
const TAG_ORDER: SkillTag[] = ['knock', 'launch', 'swing', 'area', 'amount'];
const firstTag = (s: SkillDef) => {
  const i = TAG_ORDER.findIndex((t) => s.tags?.includes(t));
  return i < 0 ? 9 : i;
};

const CX = 420;
const CY = 420;
const R_OUT = 272;
const R_IN = 150;

interface Node {
  id: string;
  x: number;
  y: number;
  a: number;
  ring: 'out' | 'in';
  kind: DmgKind | 'none';
}

const nodes = new Map<string, Node>();
const sectors: { kind: DmgKind | 'none'; a0: number; a1: number; n: number }[] = [];
(function layout() {
  const groups = KIND_ORDER.map((k) => ({ k, list: ACTIVES.filter((s) => (s.dmg?.kind ?? 'none') === k).sort((a, b) => firstTag(a) - firstTag(b)) })).filter((g) => g.list.length);
  const gap = 2;
  const slots = ACTIVES.length + gap * groups.length;
  const step = (Math.PI * 2) / slots;
  let a = -Math.PI / 2 + step * (gap / 2);
  for (const g of groups) {
    const a0 = a - step / 2;
    for (const s of g.list) {
      nodes.set(s.id, { id: s.id, a, ring: 'out', kind: g.k, x: CX + Math.cos(a) * R_OUT, y: CY + Math.sin(a) * R_OUT });
      a += step;
    }
    sectors.push({ kind: g.k, a0, a1: a - step / 2, n: g.list.length });
    a += step * gap;
  }
  // 強化: 同じ強化が効くスキルの平均の向きに並べると線が短くなるが、重なるので等間隔にする（進化先の多い順）
  const pstep = (Math.PI * 2) / PASSIVES.length;
  const sorted = [...PASSIVES].sort((p, q) => {
    const ang = (id: string) => {
      const xs = ACTIVES.filter((s) => s.evo?.with === id).map((s) => nodes.get(s.id)!.a);
      if (!xs.length) return 99;
      const sx = xs.reduce((m, t) => m + Math.cos(t), 0);
      const sy = xs.reduce((m, t) => m + Math.sin(t), 0);
      return (Math.atan2(sy, sx) + Math.PI * 2.5) % (Math.PI * 2);
    };
    return ang(p.id) - ang(q.id);
  });
  sorted.forEach((s, i) => {
    const t = -Math.PI / 2 + i * pstep;
    nodes.set(s.id, { id: s.id, a: t, ring: 'in', kind: 'none', x: CX + Math.cos(t) * R_IN, y: CY + Math.sin(t) * R_IN });
  });
})();

type EdgeKind = 'evo' | 'combo' | 'boost';
interface Edge {
  a: string;
  b: string;
  kind: EdgeKind;
  title: string;
}
const EDGES: Edge[] = [];
(function edges() {
  for (const s of ACTIVES) if (s.evo && SKILL_MAP[s.evo.with]) EDGES.push({ a: s.id, b: s.evo.with, kind: 'evo', title: `進化「${s.evo.name}」` });
  const seen = new Set<string>();
  for (const c of COMBOS) {
    const k = [c.a, c.b].sort().join('|');
    if (seen.has(k) || !SKILL_MAP[c.a] || !SKILL_MAP[c.b]) continue;
    seen.add(k);
    EDGES.push({ a: c.a, b: c.b, kind: 'combo', title: `コンボ「${c.name}」` });
  }
  for (const l of STAT_LINKS) for (const s of ACTIVES) if (s.tags?.includes(l.tag)) EDGES.push({ a: l.passive, b: s.id, kind: 'boost', title: l.text });
})();

let hover: string | null = null;
let selected: string | null = null;

function nodeRadius(id: string): number {
  const s = SKILL_MAP[id];
  if (s.kind === 'passive') return 9 + (cfg.pas[id] ?? 0) * 1.4;
  const m = mults.get(id) ?? 1;
  return Math.max(6, Math.min(21, 7 + 4.2 * Math.log2(Math.max(1, m))));
}

function edgePath(e: Edge): string {
  const p = nodes.get(e.a)!;
  const q = nodes.get(e.b)!;
  // 中心へ少し寄せた曲線
  const mx = (p.x + q.x) / 2;
  const my = (p.y + q.y) / 2;
  const k = e.kind === 'combo' ? 0.55 : 0.3;
  const cx = mx + (CX - mx) * k;
  const cy = my + (CY - my) * k;
  return `M${p.x.toFixed(1)},${p.y.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${q.x.toFixed(1)},${q.y.toFixed(1)}`;
}

function arc(r: number, a0: number, a1: number): string {
  const x0 = CX + Math.cos(a0) * r;
  const y0 = CY + Math.sin(a0) * r;
  const x1 = CX + Math.cos(a1) * r;
  const y1 = CY + Math.sin(a1) * r;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${x0.toFixed(1)},${y0.toFixed(1)} A${r},${r} 0 ${large} 1 ${x1.toFixed(1)},${y1.toFixed(1)}`;
}

function renderMap(): void {
  const focus = selected ?? hover;
  const near = new Set<string>();
  if (focus) {
    near.add(focus);
    for (const e of EDGES) {
      if (e.a === focus) near.add(e.b);
      if (e.b === focus) near.add(e.a);
    }
  }
  const sec = sectors
    .map((s) => {
      const mid = (s.a0 + s.a1) / 2;
      const lr = R_OUT - 40;
      const color = s.kind === 'none' ? '#8c96a3' : DMG_KINDS[s.kind].color;
      return `<path d="${arc(R_OUT - 22, s.a0 + 0.01, s.a1 - 0.01)}" class="sector" style="stroke:${color}" />
        <text x="${(CX + Math.cos(mid) * lr).toFixed(1)}" y="${(CY + Math.sin(mid) * lr).toFixed(1)}" class="sector-label" style="fill:${color}">${KIND_LABEL[s.kind]} ${s.n}</text>`;
    })
    .join('');
  const edges = EDGES.filter((e) => e.kind !== 'boost' || (focus && (e.a === focus || e.b === focus)))
    .map((e) => {
      const on = focus ? e.a === focus || e.b === focus : false;
      const cls = `edge ${e.kind}${on ? ' on' : ''}${focus && !on ? ' dim' : ''}`;
      return `<path d="${edgePath(e)}" class="${cls}"><title>${esc(e.title)}</title></path>`;
    })
    .join('');
  const outs = [...nodes.values()]
    .map((n) => {
      const s = SKILL_MAP[n.id];
      const r = nodeRadius(n.id);
      const color = n.ring === 'in' ? '#c9d1db' : kindColor(s.dmg?.kind);
      const owned = n.ring === 'in' && (cfg.pas[n.id] ?? 0) > 0;
      const cls = `node ${n.ring}${focus ? (near.has(n.id) ? ' near' : ' dim') : ''}${n.id === focus ? ' focus' : ''}${owned ? ' owned' : ''}`;
      const m = mults.get(n.id) ?? 1;
      const label =
        n.ring === 'out'
          ? (() => {
              const deg = (n.a * 180) / Math.PI;
              const flip = deg > 90 && deg < 270;
              const lx = CX + Math.cos(n.a) * (R_OUT + 24);
              const ly = CY + Math.sin(n.a) * (R_OUT + 24);
              const name = s.name.length > 9 ? `${s.name.slice(0, 8)}…` : s.name;
              return `<text class="nlabel" x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" transform="rotate(${(flip ? deg + 180 : deg).toFixed(1)} ${lx.toFixed(1)} ${ly.toFixed(1)})" text-anchor="${flip ? 'end' : 'start'}">${esc(name)}</text>`;
            })()
          : '';
      const aria = n.ring === 'out' ? `${s.name}、${s.dmg ? DMG_KINDS[s.dmg.kind].name : 'ダメージなし'}、倍率 ${m.toFixed(2)}` : `${s.name}（強化）、Lv ${cfg.pas[n.id] ?? 0}`;
      return `<g class="${cls}" data-node="${n.id}" tabindex="0" role="button" aria-label="${esc(aria)}" aria-pressed="${n.id === selected}" style="--c:${color}">
        <circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${r.toFixed(1)}" />
        <text class="emoji" x="${n.x.toFixed(1)}" y="${(n.y + r * 0.36).toFixed(1)}" style="font-size:${(r * 1.05).toFixed(1)}px">${s.emoji}</text>
        ${label}
      </g>`;
    })
    .join('');
  const center = focus
    ? `<text class="center big" x="${CX}" y="${CY - 6}">${esc(SKILL_MAP[focus].name)}</text><text class="center" x="${CX}" y="${CY + 18}">つながり ${near.size - 1}</text>`
    : `<text class="center big" x="${CX}" y="${CY - 6}">攻撃スキル ${ACTIVES.length}</text><text class="center" x="${CX}" y="${CY + 18}">強化 ${PASSIVES.length}</text>`;
  $('map').innerHTML = `<svg viewBox="0 0 ${CX * 2} ${CY * 2}" role="group" aria-label="スキルの勢力図">
    <circle cx="${CX}" cy="${CY}" r="${R_OUT}" class="ring" />
    <circle cx="${CX}" cy="${CY}" r="${R_IN}" class="ring inner" />
    ${sec}<g class="edges">${edges}</g>${outs}${center}
  </svg>`;
}

function renderLegend(): void {
  $('map-legend').innerHTML = `
    <li><svg width="28" height="10" aria-hidden="true"><path d="M2,5 L26,5" class="edge evo on" /></svg>進化（スキルと強化）</li>
    <li><svg width="28" height="10" aria-hidden="true"><path d="M2,5 L26,5" class="edge combo on" /></svg>コンボ（両方持つと追加の効果）</li>
    <li><svg width="28" height="10" aria-hidden="true"><path d="M2,5 L26,5" class="edge boost on" /></svg>強化の効き先（選んだときだけ）</li>
    ${(['phys', 'impact', 'true', 'magic'] as DmgKind[]).map((k) => `<li><span class="dot" style="--c:${DMG_KINDS[k].color}"></span>${DMG_KINDS[k].name}</li>`).join('')}`;
}

function rankIn(id: string): string {
  const s = SKILL_MAP[id];
  const same = ACTIVES.filter((x) => x.dmg?.kind === s.dmg?.kind).sort((a, b) => (mults.get(b.id) ?? 1) - (mults.get(a.id) ?? 1));
  return `${same.findIndex((x) => x.id === id) + 1} 位 / ${same.length}`;
}

function renderDetail(): void {
  const id = selected ?? hover;
  const el = $('detail');
  if (!id) {
    const top = [...ACTIVES].sort((a, b) => (mults.get(b.id) ?? 1) - (mults.get(a.id) ?? 1)).slice(0, 8);
    el.innerHTML = `<h3 class="d-title">いま強いスキル</h3>
      <ol class="toplist">${top.map((s) => `<li><button type="button" class="link" data-pick="${s.id}"><span class="dot" style="--c:${kindColor(s.dmg?.kind)}"></span>${s.emoji} ${esc(s.name)}</button><b>${fx(mults.get(s.id) ?? 1)}</b></li>`).join('')}</ol>
      <p class="hint">丸を選ぶ（クリック・Enter）と、ここに詳細が出ます。Esc で選ぶのをやめます。</p>`;
    return;
  }
  const s = SKILL_MAP[id];
  const links = synergyLinks(id);
  const group = (k: EdgeKind, name: string) => {
    const xs = links.filter((l) => l.kind === k);
    if (!xs.length) return '';
    const shown = xs.slice(0, 12);
    return `<h4>${name} <small>${xs.length}</small></h4><ul class="links">${shown
      .map((l) => {
        const o = SKILL_MAP[l.other];
        return `<li><button type="button" class="link" data-pick="${l.other}">${o?.emoji ?? ''} ${esc(o?.name ?? l.other)}</button><span>${esc(l.title)}。${esc(l.desc)}</span></li>`;
      })
      .join('')}${xs.length > shown.length ? `<li class="more">ほか ${xs.length - shown.length} 件</li>` : ''}</ul>`;
  };
  if (s.kind === 'active') {
    const items = itemsForSkill(id).slice(0, 10);
    el.innerHTML = `<div class="d-head" style="--c:${kindColor(s.dmg?.kind)}">
        <span class="d-emoji">${s.emoji}</span>
        <div><h3 class="d-title">${esc(s.name)}</h3><p class="d-kind">${esc(ratioText(s))}</p></div>
        <p class="d-mult">${fx(mults.get(id) ?? 1)}<small>${s.dmg ? rankIn(id) : ''}</small></p>
      </div>
      <p class="d-desc">${esc(s.desc)}</p>
      ${s.tags?.length ? `<p class="tags">${s.tags.map((t) => `<span>${TAG_NAME[t]}</span>`).join('')}</p>` : ''}
      ${group('evo', '進化')}${group('combo', 'コンボ')}${group('boost', '強化の効き先')}
      ${items.length ? `<h4>相性のよいアイテム <small>${itemsForSkill(id).length}</small></h4><p class="item-chips">${items.map((it) => `<span title="${esc(it.desc)}" class="${cfg.items.includes(it.id) ? 'on' : ''}">${it.emoji} ${esc(it.name)}</span>`).join('')}</p>` : ''}`;
  } else {
    el.innerHTML = `<div class="d-head" style="--c:#c9d1db">
        <span class="d-emoji">${s.emoji}</span>
        <div><h3 class="d-title">${esc(s.name)}</h3><p class="d-kind">強化・いまの設定 Lv ${cfg.pas[id] ?? 0} / ${s.max}</p></div>
      </div>
      <p class="d-desc">${esc(s.desc)}（1 段ごと: ${esc(s.up)}）</p>
      ${group('evo', '進化させるスキル')}${group('boost', '強化の効き先')}`;
  }
}

function pick(id: string | null, via: string): void {
  selected = id && selected === id ? null : id;
  renderMap();
  renderDetail();
  if (selected) {
    const s = SKILL_MAP[selected];
    log('skillmap.select', { id: selected, via }, { kind: s.dmg?.kind ?? s.kind, mult: Math.round((mults.get(selected) ?? 1) * 100) / 100 });
  }
}

function bindMap(): void {
  const map = $('map');
  map.addEventListener('pointerover', (e) => {
    const g = (e.target as Element).closest('[data-node]');
    const id = g?.getAttribute('data-node') ?? null;
    if (id === hover) return;
    hover = id;
    if (!selected) {
      renderMap();
      renderDetail();
    }
  });
  map.addEventListener('pointerleave', () => {
    hover = null;
    if (!selected) {
      renderMap();
      renderDetail();
    }
  });
  map.addEventListener('click', (e) => {
    const g = (e.target as Element).closest('[data-node]');
    pick(g?.getAttribute('data-node') ?? null, 'click');
  });
  map.addEventListener('keydown', (e) => {
    const g = (e.target as Element).closest('[data-node]');
    if (g && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      const id = g.getAttribute('data-node')!;
      pick(id, 'key');
      (document.querySelector(`[data-node="${id}"]`) as SVGGElement | null)?.focus();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && selected) pick(null, 'esc');
  });
  // 詳細欄・組み合わせの札から、別のスキルを選ぶ
  document.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-pick]');
    if (!b) return;
    selected = null;
    pick(b.dataset.pick!, 'link');
    if (b.closest('#clusters')) $('map').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}

// ====================================================================== 3. 噛み合い方
const CURVE_COLS: ColId[] = ['phys', 'magic', 'true', 'impact', 'chain', 'weapon'];

function renderCurve(): void {
  const W = 760;
  const H = 340;
  const L = 52;
  const R = 18;
  const T = 16;
  const B = 38;
  const tMax = 20;
  const hpMax = enemyHpScale(tMax * 60);
  const yMax = Math.max(hpMax, ...CURVE_COLS.map((c) => cols[c])) * 1.15;
  const ly = (v: number) => T + (H - T - B) * (1 - Math.log(Math.max(1, v)) / Math.log(yMax));
  const lx = (m: number) => L + ((W - L - R) * m) / tMax;
  const ticks = [1, 2, 3, 5, 10, 20, 50, 100].filter((v) => v <= yMax);
  const grid = ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${ly(v)}" y2="${ly(v)}" class="grid" /><text x="${L - 8}" y="${ly(v) + 4}" class="axis" text-anchor="end">×${v}</text>`).join('');
  const xt = [0, 5, 10, 15, 20].map((m) => `<text x="${lx(m)}" y="${H - B + 20}" class="axis" text-anchor="middle">${m} 分</text>`).join('');
  let hp = '';
  for (let m = 0; m <= tMax; m += 0.25) hp += `${m === 0 ? 'M' : 'L'}${lx(m).toFixed(1)},${ly(enemyHpScale(m * 60)).toFixed(1)}`;
  // 右端の名前: 値の近い線どうしで重ならないよう、縦に 14 ずつ離す
  const labels = [
    ...CURVE_COLS.map((id) => {
      const c = COLS.find((x) => x.id === id)!;
      return { y: ly(cols[id]) - 6, color: c.color, text: `${c.short} ${fx(cols[id])}`, cls: 'mlabel' };
    }),
    { y: ly(hpMax) - 6, color: '#f0544f', text: `敵の体力 ${fx(hpMax)}`, cls: 'hp-label' },
  ].sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) labels[i].y = Math.max(labels[i].y, labels[i - 1].y + 14);
  for (let i = labels.length - 1; i >= 0; i--) labels[i].y = Math.min(labels[i].y, i === labels.length - 1 ? H - B - 4 : labels[i + 1].y - 14);
  const labelSvg = labels.map((l) => `<text x="${W - R - 4}" y="${l.y.toFixed(1)}" text-anchor="end" class="${l.cls}" style="fill:${l.color}">${esc(l.text)}</text>`).join('');
  const crosses: { x: number; y: number; m: number; color: string }[] = [];
  const lines = CURVE_COLS.map((id) => {
    const c = COLS.find((x) => x.id === id)!;
    const v = cols[id];
    // 敵の体力に追い越される時刻（倍率 = 敵の体力の倍率）
    let cross = -1;
    for (let m = 0; m <= tMax; m += 0.05)
      if (enemyHpScale(m * 60) > v) {
        cross = m;
        break;
      }
    if (cross >= 0) crosses.push({ x: lx(cross), y: ly(v), m: cross, color: c.color });
    return `<line x1="${L}" x2="${W - R}" y1="${ly(v)}" y2="${ly(v)}" class="mline" style="stroke:${c.color}" />`;
  }).join('');
  // 追い越される時刻: 敵の体力の線は右上へ伸びるので、数字は点の左上に出す。
  // 近い点が続くときは、左上と右下へ交互に出し、隣の点と線に重ならないようにする
  crosses.sort((a, b) => a.x - b.x);
  let prev = -Infinity;
  let below = false;
  const crossSvg = crosses
    .map((p) => {
      below = p.x - prev < 48 ? !below : false;
      prev = p.x;
      const tx = below ? p.x + 7 : p.x - 7;
      const ty = below ? p.y + 16 : p.y - 7;
      return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" class="cross" style="fill:${p.color}" /><text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${below ? 'start' : 'end'}" class="cross-label" style="fill:${p.color}">${p.m.toFixed(1)} 分</text>`;
    })
    .join('');
  const now = lx(cfg.minutes);
  $('curve').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="経過時間と敵の体力の倍率、種類ごとの倍率の比べ">
    ${grid}${xt}
    <path d="${hp}" class="hp" />
    ${lines}${crossSvg}${labelSvg}
    <line x1="${now}" x2="${now}" y1="${T}" y2="${H - B}" class="now" />
    <text x="${now + 5}" y="${T + 12}" class="now-label">いま ${cfg.minutes} 分（敵の体力 ${fx(enemyHpScale(cfg.minutes * 60))}）</text>
  </svg>`;
  const hpNow = enemyHpScale(cfg.minutes * 60);
  const eff = COLS.map((c) => ({ c, e: cols[c.id] / hpNow })).sort((a, b) => b.e - a.e);
  const emax = Math.max(1.2, ...eff.map((x) => x.e));
  $('eff').innerHTML = `<h3>効き目（${cfg.minutes} 分）</h3><p class="hint">効き目 = 倍率 ÷ 敵の体力の倍率。1 を下回ると、始めたときより倒しにくい。</p>
    <ul class="effbars">${eff
      .map(
        ({ c, e }) => `<li style="--c:${c.color}"><span class="n">${esc(c.name)}</span><span class="bar"><span style="--w:${(e / emax) * 100}%"></span><i style="--x:${(1 / emax) * 100}%"></i></span><b class="${e < 1 ? 'low' : ''}">${e.toFixed(2)}</b></li>`,
      )
      .join('')}</ul>`;
}

// ====================================================================== 4. 相性の表
interface HeatRow {
  group: string;
  label: string;
  title: string;
  next: Cfg | null;
  note?: string;
}

function heatRows(): HeatRow[] {
  const rows: HeatRow[] = [];
  rows.push({ group: '成長', label: '🔨 棒を鍛える +5 段', title: '武器の AD +50%（元の AD に対して）', next: { ...cfg, weaponLv: cfg.weaponLv + 5 } });
  rows.push({ group: '成長', label: '🧱 衝撃で倒す +200 体', title: `衝撃力 +${(200 * IMPACT.perKill).toFixed(0)}`, next: { ...cfg, kills: cfg.kills + 200 } });
  for (const id of PAS_IDS) {
    const s = SKILL_MAP[id];
    const lv = cfg.pas[id] ?? 0;
    rows.push({ group: '強化', label: `${s.emoji} ${s.name}`, title: s.up, next: lv < s.max ? { ...cfg, pas: { ...cfg.pas, [id]: lv + 1 } } : null, note: lv < s.max ? `Lv ${lv} → ${lv + 1}` : `Lv ${lv}（最大）` });
  }
  for (const it of DMG_ITEMS) {
    const has = cfg.items.includes(it.id);
    rows.push({
      group: 'アイテム',
      label: `${it.emoji} ${it.name}`,
      title: it.desc,
      next: has ? { ...cfg, items: cfg.items.filter((x) => x !== it.id) } : { ...cfg, items: [...cfg.items, it.id] },
      note: has ? '持っている（外すと）' : cfg.items.length >= ITEM_SLOTS ? '枠がいっぱい（足したら）' : '',
    });
  }
  return rows;
}

function renderHeat(): void {
  const rows = heatRows();
  let lastGroup = '';
  const body = rows
    .map((r) => {
      const head = r.group !== lastGroup ? `<tr class="grp"><th colspan="${COLS.length + 1}" scope="colgroup">${r.group}</th></tr>` : '';
      lastGroup = r.group;
      let cells = '';
      if (!r.next) cells = COLS.map(() => '<td class="na">-</td>').join('');
      else {
        const k = calc(r.next);
        const m = colMults(k, r.next);
        const has = r.next.items.length < cfg.items.length;
        cells = COLS.map((c) => {
          // 持っているアイテムは「外すと失う分」を、持っているときから見た割合で出す
          const d = has ? (cols[c.id] / m[c.id] - 1) * 100 : (m[c.id] / cols[c.id] - 1) * 100;
          const a = Math.min(1, Math.abs(d) / 40);
          const txt = Math.abs(d) < 0.5 ? '' : `${d > 0 ? '+' : ''}${Math.round(d)}%`;
          return `<td style="--c:${c.color};--a:${a.toFixed(3)}" class="${d < 0 ? 'neg' : ''}">${txt}</td>`;
        }).join('');
      }
      return `${head}<tr><th scope="row" title="${esc(r.title)}">${esc(r.label)}${r.note ? `<small>${esc(r.note)}</small>` : ''}</th>${cells}</tr>`;
    })
    .join('');
  $('heat').innerHTML = `<table class="heat">
    <caption id="heat-caption">強化とアイテムを 1 つ足したときの、種類ごとの倍率の変わり方（%）</caption>
    <thead><tr><th scope="col">強化・アイテム</th>${COLS.map((c) => `<th scope="col" style="--c:${c.color}"><span>${esc(c.name)}</span><small>${fx(cols[c.id])}</small></th>`).join('')}</tr></thead>
    <tbody>${body}</tbody>
  </table>`;
}

// ====================================================================== 5. 固まると強い組み合わせ
interface Cluster {
  key: string;
  name: string;
  why: string;
  members: string[];
  passives: string[];
  items: string[];
  links: number;
  combos: number;
  avg: number;
  score: number;
}

function buildClusters(): Cluster[] {
  const out: Cluster[] = [];
  const finish = (key: string, name: string, why: string, members: string[], extraPassives: string[]) => {
    const ms = [...new Set(members)].filter((id) => SKILL_MAP[id]?.kind === 'active');
    if (ms.length < 2) return;
    const comboEdges = EDGES.filter((e) => e.kind === 'combo' && ms.includes(e.a) && ms.includes(e.b)).length;
    const evoP = ms.map((id) => SKILL_MAP[id].evo?.with).filter((x): x is string => !!x);
    const boostP = STAT_LINKS.filter((l) => ms.filter((id) => SKILL_MAP[id].tags?.includes(l.tag)).length >= 2).map((l) => l.passive);
    const passives = [...new Set([...extraPassives, ...evoP.filter((p, i) => evoP.indexOf(p) !== i), ...boostP])].filter((id) => SKILL_MAP[id]);
    const items = ITEMS.filter((it) => {
      const linked = new Set(itemsForSkillCache(it.id));
      return ms.filter((id) => linked.has(id)).length >= Math.min(2, ms.length);
    }).map((it) => it.id);
    const links = comboEdges * 2 + passives.length + Math.min(4, items.length);
    const avg = mean(ms.map((id) => mults.get(id) ?? 1));
    out.push({ key, name, why, members: ms, passives, items, links, combos: comboEdges, avg, score: avg * (1 + 0.1 * links) });
  };
  // コンボの名前ごと（例: 感電 = 雷 + 水風船・牛乳・シャボン玉・消火器）
  const byName = new Map<string, { desc: string; ids: string[] }>();
  for (const c of COMBOS) {
    const g = byName.get(c.name) ?? { desc: c.desc, ids: [] };
    g.ids.push(c.a, c.b);
    byName.set(c.name, g);
  }
  for (const [name, g] of byName) finish(`combo:${name}`, `コンボ「${name}」`, g.desc, g.ids, []);
  // 強化の効き先ごと（その性質を持つスキルのうち、いまの倍率が高い 5 つ）
  for (const l of STAT_LINKS) {
    const top = ACTIVES.filter((s) => s.tags?.includes(l.tag))
      .sort((a, b) => (mults.get(b.id) ?? 1) - (mults.get(a.id) ?? 1))
      .slice(0, 5)
      .map((s) => s.id);
    finish(`tag:${l.passive}:${l.tag}`, `${SKILL_MAP[l.passive].name} × ${TAG_NAME[l.tag]}`, l.text, top, [l.passive]);
  }
  return out.sort((a, b) => b.score - a.score || b.combos - a.combos || b.members.length - a.members.length);
}

const linkCache = new Map<string, string[]>();
function itemsForSkillCache(itemId: string): string[] {
  let v = linkCache.get(itemId);
  if (!v) {
    v = itemLinks(itemId).map((l) => l.other);
    linkCache.set(itemId, v);
  }
  return v;
}

function renderClusters(): void {
  const list = buildClusters().slice(0, 8);
  const max = Math.max(...list.map((c) => c.score), 1);
  $('clusters').innerHTML = list
    .map((c, i) => {
      const kinds = [...new Set(c.members.map((id) => SKILL_MAP[id].dmg?.kind).filter(Boolean))] as DmgKind[];
      return `<article class="cluster">
        <header>
          <span class="rank">${i + 1}</span>
          <div><h3>${esc(c.name)}</h3><p class="why">${esc(c.why)}</p></div>
          <p class="score"><b>${c.score.toFixed(2)}</b><small>平均 ${fx(c.avg)}・つながり ${c.links}</small></p>
        </header>
        <div class="sbar" aria-hidden="true"><span style="--w:${(c.score / max) * 100}%">${kinds.map((k) => `<i style="--c:${DMG_KINDS[k].color}"></i>`).join('')}</span></div>
        <ul class="members">${c.members
          .map((id) => {
            const s = SKILL_MAP[id];
            return `<li><button type="button" class="link" data-pick="${id}"><span class="dot" style="--c:${kindColor(s.dmg?.kind)}"></span>${s.emoji} ${esc(s.name)}</button><b>${fx(mults.get(id) ?? 1)}</b></li>`;
          })
          .join('')}</ul>
        ${c.passives.length || c.items.length ? `<p class="support">${c.passives.map((id) => `<span class="${(cfg.pas[id] ?? 0) > 0 ? 'on' : ''}">${SKILL_MAP[id].emoji} ${esc(SKILL_MAP[id].name)}</span>`).join('')}${c.items
          .slice(0, 4)
          .map((id) => `<span class="it ${cfg.items.includes(id) ? 'on' : ''}">${ITEM_MAP[id].emoji} ${esc(ITEM_MAP[id].name)}</span>`)
          .join('')}${c.items.length > 4 ? `<span class="more">ほか ${c.items.length - 4}</span>` : ''}</p>` : ''}
      </article>`;
    })
    .join('');
}

// ====================================================================== 全体の更新
let frame = 0;
function update(): void {
  // 数値はその場で計算する（ログに今の値を書くため）。描画は、連続したスライダーの入力でも次の描画で 1 回だけにする
  cur = calc(cfg);
  cols = colMults(cur, cfg);
  mults = new Map(ACTIVES.map((s) => [s.id, skillMult(s, cur)]));
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    try {
      renderPowers();
      renderMap();
      renderDetail();
      renderCurve();
      renderHeat();
      renderClusters();
    } catch (e) {
      log('skillmap.exception', { where: 'update' }, { message: String(e), stack: (e as Error)?.stack ?? null });
      throw e;
    }
  });
}

window.addEventListener('error', (e) => log('skillmap.exception', { message: e.message, source: e.filename, line: e.lineno }, { stack: e.error?.stack ?? null }));
window.addEventListener('unhandledrejection', (e) => log('skillmap.exception.promise', { message: String((e.reason as Error)?.message ?? e.reason) }, { stack: (e.reason as Error)?.stack ?? null }));

renderControls();
bindControls();
bindMap();
renderLegend();
update();
log('skillmap.start', { actives: ACTIVES.length, passives: PASSIVES.length, items: DMG_ITEMS.length, combos: COMBOS.length, edges: EDGES.length }, summary());
