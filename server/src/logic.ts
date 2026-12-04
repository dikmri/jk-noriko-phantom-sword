/**
 * ランキングのサーバー（Cloudflare Workers）で使う、外の仕組みに頼らない計算。
 * Workers でも bun のテストでも同じように動く（Web Crypto だけを使う）。
 */

/** 日本時間（UTC+9）での日・週（月曜始まり、その月曜の日付）・月の区切り。 */
export function periodKeys(ms: number): { day: string; week: string; month: string } {
  const jst = new Date(ms + 9 * 3600_000);
  const y = jst.getUTCFullYear();
  const m = jst.getUTCMonth();
  const d = jst.getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${y}-${pad(m + 1)}-${pad(d)}`;
  const dow = (jst.getUTCDay() + 6) % 7; // 月曜 = 0
  const mon = new Date(Date.UTC(y, m, d - dow));
  const week = `${mon.getUTCFullYear()}-${pad(mon.getUTCMonth() + 1)}-${pad(mon.getUTCDate())}`;
  return { day, week, month: `${y}-${pad(m + 1)}` };
}

/** 名前を整える。前後の空白を取り、制御文字と書字方向の制御文字を除き、12 文字まで。使えなければ null。 */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = [...raw.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '').trim()].slice(0, 12).join('').trim();
  return s.length ? s : null;
}

/**
 * この接続元（Origin）からの通信を許可するか。
 * allowed は「,」区切りの一覧。allowDev（手元の wrangler dev だけ true）のときは、
 * 自分の PC（localhost・127.0.0.1・[::1]）のどの番号からでも許可する（開発サーバーの番号は空きによってずれるため）。
 */
export function originAllowed(origin: string, allowed: string, allowDev: boolean): boolean {
  if (!origin) return false;
  if (allowed.split(',').some((s) => s.trim() === origin)) return true;
  return allowDev && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(origin);
}

/** 3 面クリアにかかる、ゲーム内の時間の下限（これより速いクリアは、ありえない） */
export const MIN_CLEAR_MS = 90_000;
/** 読み込みと通信にかかる時間として、大目に見る分 */
const SLACK_MS = 45_000;

export interface TimingInput {
  /** 始めるときの券を出した時刻（サーバーの時計） */
  issuedAt: number;
  /** 記録を受け取った時刻（サーバーの時計） */
  now: number;
  /** スコア（ゲーム内の時間） */
  timeMs: number;
  /** 記録した、1 フレームごとの実時間の合計 */
  realMs: number;
  frames: number;
}

/**
 * 時間のつじつまを調べる。
 * - ゲーム内の時間は、記録した実時間を超えない（メニューの間も実時間は進む）
 * - 記録した実時間は、サーバーで実際に過ぎた時間を超えない（時計を速める道具）
 * - サーバーで過ぎた時間は、記録した実時間 + 読み込みの分を大きく超えない（画面を離れた・時計を遅くする道具）
 */
export function checkTiming(t: TimingInput): { ok: boolean; reason?: string } {
  const wall = t.now - t.issuedAt;
  if (!(t.timeMs > 0 && t.realMs > 0 && t.frames > 0)) return { ok: false, reason: 'bad' };
  if (t.timeMs < MIN_CLEAR_MS) return { ok: false, reason: 'tooFast' };
  if (t.timeMs > t.realMs + 1000) return { ok: false, reason: 'game>real' };
  if (t.realMs > wall + 3000) return { ok: false, reason: 'real>wall' };
  if (wall > t.realMs * 1.03 + SLACK_MS) return { ok: false, reason: 'wall>>real' };
  if (t.frames / (t.realMs / 1000) > 520) return { ok: false, reason: 'fps' };
  return { ok: true };
}

// ------------------------------------------------------------------ 署名
const enc = new TextEncoder();

export function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret: string, msg: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

export interface RunTicket {
  runId: string;
  seed: number;
  issuedAt: number;
  ver: string;
}

const ticketMsg = (r: RunTicket) => `v1|${r.runId}|${r.seed}|${r.issuedAt}|${r.ver}`;

/** 始めるときの券（HMAC-SHA256）。 */
export async function signRun(secret: string, r: RunTicket): Promise<string> {
  return b64url(await hmac(secret, ticketMsg(r)));
}

/** 券が正しいか（長さの違いと中身の違いを、同じ手間で比べる）。 */
export async function verifyRun(secret: string, r: RunTicket, token: string): Promise<boolean> {
  const want = await signRun(secret, r);
  if (typeof token !== 'string' || token.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}

export async function sha256hex(data: Uint8Array | string): Promise<string> {
  const buf = typeof data === 'string' ? enc.encode(data) : data;
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf as BufferSource));
  return [...h].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------ ランキングの SQL（D1 / SQLite）
export type Period = 'day' | 'week' | 'month' | 'all';
/** ランキングに載せる件数 */
export const RANKING_LIMIT = 100;

/** 期間と状態の絞り込み。onlyVerified なら検証済みだけ。 */
export function runFilter(p: Period, keys: { day: string; week: string; month: string }, onlyVerified: boolean): { where: string; args: string[] } {
  const where = (p === 'all' ? '1 = 1' : `${p} = ?`) + (onlyVerified ? " AND status = 'verified'" : " AND status IN ('submitted','verified')");
  return { where, args: p === 'all' ? [] : [keys[p]] };
}

/** ランキングの一覧（速い順）。同じ人の記録も、記録ごとに別の順位で載せる。 */
export function rankingSql(where: string): string {
  return `SELECT id, name, time_ms, level, kills, weapon, route, submitted_at, status, ver, ok_reports, ng_reports, (replay IS NOT NULL) AS has_replay, player
     FROM runs WHERE ${where} ORDER BY time_ms, submitted_at LIMIT ${RANKING_LIMIT}`;
}

/** 送った記録より上にある記録の数（引数: 絞り込みの値, time_ms, time_ms, submitted_at）。同じタイムなら先に送った記録が上。 */
export function rankOfSql(where: string): string {
  return `SELECT COUNT(*) AS n FROM runs WHERE ${where} AND (time_ms < ? OR (time_ms = ? AND submitted_at < ?))`;
}

/** 古いリプレイを消す（引数: これより前に送った記録が対象）。全期間のランキングに載っている記録のリプレイは残す。 */
export function pruneReplaySql(): string {
  return `UPDATE runs SET replay = NULL WHERE replay IS NOT NULL AND submitted_at < ? AND id NOT IN (
        SELECT id FROM runs WHERE status IN ('submitted','verified') ORDER BY time_ms, submitted_at LIMIT ${RANKING_LIMIT})`;
}
