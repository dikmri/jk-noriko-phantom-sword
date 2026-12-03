/**
 * ランキングのサーバー（Cloudflare Workers）との通信。
 */
import { log } from '../log';
import { b64urlRandom } from './ids';

declare const __BUILD_VER__: string;

/** ゲームの版（ビルドしたときのコミット。開発サーバーでは dev）。リプレイは同じ版でしか再生できない */
export const GAME_VER: string = typeof __BUILD_VER__ === 'string' ? __BUILD_VER__ : 'dev';

/** 公開したランキングのサーバー */
export const PROD_API = 'https://noriran.pages.dev';

/** 手元（開発サーバー・手元のビルド）では、手元のサーバー（wrangler dev）を使う */
export const API_BASE = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) ? 'http://127.0.0.1:8799' : PROD_API;

const PLAYER_KEY = 'jknoriko.player';
const NAME_KEY = 'jknoriko.name';
const ADMIN_KEY = 'jknoriko.adminKey';

function store(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** この端末の番号（ランキングで「1 人 1 つ」にまとめるのに使う。名前とは別） */
export function playerId(): string {
  const s = store();
  let id = s?.getItem(PLAYER_KEY) ?? '';
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    id = b64urlRandom(12);
    try {
      s?.setItem(PLAYER_KEY, id);
    } catch {
      /* 保存できなくても続ける */
    }
  }
  return id;
}

export function playerName(): string {
  return store()?.getItem(NAME_KEY) ?? '';
}

export function setPlayerName(n: string): void {
  try {
    store()?.setItem(NAME_KEY, n);
  } catch {
    /* 保存できなくても続ける */
  }
}

export function adminKey(): string {
  return store()?.getItem(ADMIN_KEY) ?? '';
}

export function setAdminKey(k: string): void {
  try {
    if (k) store()?.setItem(ADMIN_KEY, k);
    else store()?.removeItem(ADMIN_KEY);
  } catch {
    /* 保存できなくても続ける */
  }
}

export class ApiError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

async function call<T>(path: string, init: RequestInit = {}, timeoutMs = 15000): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(API_BASE + path, { ...init, signal: ctl.signal });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new ApiError(res.status, data.error ?? `http${res.status}`);
    return data;
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError(0, ctl.signal.aborted ? 'timeout' : 'network');
    // 接続先と理由を残す（network は、サーバーが止まっている・接続元を許可していない（CORS）のどちらか）
    log('net.error', { base: API_BASE, path: path.split('?')[0], method: init.method ?? 'GET', origin: location.origin }, { status: err.status, code: err.code, detail: e instanceof ApiError ? undefined : String(e) });
    throw err;
  } finally {
    clearTimeout(t);
  }
}

const jsonPost = (body: unknown, admin = false): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(admin ? { 'X-Admin-Key': adminKey() } : {}) },
  body: JSON.stringify(body),
});

export interface Ticket {
  runId: string;
  seed: number;
  issuedAt: number;
  ver: string;
  token: string;
}

export async function startRun(): Promise<Ticket> {
  const t = await call<Ticket>('/api/runs/start', jsonPost({ ver: GAME_VER, player: playerId() }));
  log('net.start', { ver: GAME_VER }, { runId: t.runId });
  return t;
}

export type Period = 'day' | 'week' | 'month' | 'all';

export interface FinishMeta {
  timeMs: number;
  realMs: number;
  frames: number;
  level: number;
  kills: number;
  weapon: string;
  route: string[];
  finalHash: string;
}

function toB64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

async function sha256hex(b: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource));
  return [...h].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export async function finishRun(t: Ticket, name: string, meta: FinishMeta, replayGz: Uint8Array): Promise<{ ranks: Record<Period, number | null> }> {
  const sha = await sha256hex(replayGz);
  const r = await call<{ ranks: Record<Period, number | null> }>(`/api/runs/${t.runId}/finish`, jsonPost({ token: t.token, name, player: playerId(), meta, replay: toB64(replayGz), sha }), 60000);
  log('net.finish', { runId: t.runId, bytes: replayGz.length }, { ranks: r.ranks });
  return r;
}

export interface RankRow {
  rank: number;
  id: string;
  name: string;
  timeMs: number;
  level: number;
  kills: number;
  weapon: string;
  route: string[];
  at: number;
  verified: boolean;
  ver: string;
  reports: { ok: number; ng: number };
  replay: boolean;
  mine: boolean;
}

export function rankings(period: Period, verifiedOnly: boolean): Promise<{ period: Period; key: string; list: RankRow[] }> {
  return call(`/api/rankings?period=${period}&verified=${verifiedOnly ? 1 : 0}&player=${encodeURIComponent(playerId())}`);
}

export interface RunInfo {
  id: string;
  name: string;
  time_ms: number;
  real_ms: number;
  frames: number;
  final_hash: string;
  ver: string;
  status: string;
}

export function runInfo(id: string): Promise<RunInfo> {
  return call(`/api/runs/${encodeURIComponent(id)}`);
}

export async function fetchReplay(id: string): Promise<Uint8Array> {
  const res = await fetch(`${API_BASE}/api/runs/${encodeURIComponent(id)}/replay`);
  if (!res.ok) throw new ApiError(res.status, 'noReplay');
  return new Uint8Array(await res.arrayBuffer());
}

/** 再生して確かめた結果を送る（管理者の鍵があれば、検証済み / 却下を決める）。 */
export function reportVerify(id: string, v: { ok: boolean; hash: string; frames: number; realMs: number }, asAdmin: boolean): Promise<{ ok: boolean; status?: string }> {
  return call(`/api/runs/${encodeURIComponent(id)}/verify`, jsonPost({ ...v, player: playerId() }, asAdmin));
}

export function adminPending(): Promise<{ list: { id: string; name: string; time_ms: number; ver: string; ng_reports: number }[] }> {
  return call('/api/admin/pending', { headers: { 'X-Admin-Key': adminKey() } });
}

/** エラーの理由を、遊ぶ人に見せる言葉にする。 */
export function errorText(e: unknown): string {
  const c = e instanceof ApiError ? e.code : 'network';
  const map: Record<string, string> = {
    network: 'ランキングのサーバーにつながりませんでした',
    timeout: 'ランキングのサーバーの応答がありませんでした',
    oldVersion: 'ゲームが古い版です。ページを読み直してください',
    tooMany: '短い時間に何度も始めたため、しばらく待ってください',
    'timing:wall>>real': '途中で画面を離れた（または時計がずれた）ため、ランキングに載せられません',
    'timing:real>wall': '時計の進み方がおかしいため、ランキングに載せられません',
    'timing:game>real': '時間のつじつまが合わないため、ランキングに載せられません',
    'timing:tooFast': '速すぎる記録のため、ランキングに載せられません',
    'timing:fps': '1 秒あたりの描いた回数が多すぎるため、ランキングに載せられません',
    expired: '始めてから時間がたちすぎたため、ランキングに載せられません',
    badName: '名前が使えません',
  };
  return map[c] ?? `ランキングに送れませんでした（${c}）`;
}
