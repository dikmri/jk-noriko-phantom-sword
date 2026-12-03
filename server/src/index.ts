/**
 * JKノリコのファントム・ソード: スピードアタックのランキング（Cloudflare Workers + D1、無料枠で動かす）。
 *
 * チート対策:
 * 1. 始めるときにサーバーが乱数の種と署名つきの券を出す（都合のよい種を選べない・遊んでいない記録を送れない）
 * 2. 送られた記録の時間のつじつまを、サーバーの時計で調べる（時計を速める・遅くする道具、画面を離れた記録を弾く）
 * 3. リプレイ（全部の入力）を保存し、再生して結果が同じになるかを確かめる（管理者が検証済みにする・見た人の報告も残す）
 *
 * 秘密の値（wrangler secret put で入れる。ファイルには書かない）:
 * - RUN_SECRET: 券の署名の鍵 / IP_SALT: IP を要約するときの塩 / ADMIN_KEY: 管理者の鍵
 */
import { b64url, checkTiming, cleanName, originAllowed, periodKeys, sha256hex, signRun, verifyRun } from './logic';

// ------------------------------------------------------------------ D1 の型（使う分だけ）
interface D1Result<T> {
  results: T[];
  meta: { changes?: number };
}
interface D1Prepared {
  bind(...v: unknown[]): D1Prepared;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result<unknown>>;
}
interface D1Database {
  prepare(sql: string): D1Prepared;
  batch(s: D1Prepared[]): Promise<D1Result<unknown>[]>;
}

export interface Env {
  DB: D1Database;
  ALLOWED_ORIGINS: string;
  ALLOW_DEV: string;
  RUN_SECRET: string;
  IP_SALT: string;
  ADMIN_KEY: string;
}

/** リプレイ（gzip 後）の大きさの上限。D1 の 1 行は 2MB まで */
const MAX_REPLAY = 1_800_000;
/** 1 時間に始められる回数（IP ごと） */
const MAX_STARTS_PER_HOUR = 40;
/** 券の有効期限 */
const TICKET_TTL = 4 * 3600_000;
/** これより古く、全期間の 100 位にも入らない記録は、リプレイを消す */
const KEEP_REPLAY_MS = 40 * 86400_000;

type Period = 'day' | 'week' | 'month' | 'all';

class HttpError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

function cors(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  return originAllowed(origin, env.ALLOWED_ORIGINS, env.ALLOW_DEV === '1')
    ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,X-Admin-Key', 'Access-Control-Max-Age': '86400', Vary: 'Origin' }
    : { Vary: 'Origin' };
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
}

async function ipHash(req: Request, env: Env): Promise<string> {
  const ip = req.headers.get('CF-Connecting-IP') ?? '0.0.0.0';
  return (await sha256hex(`${env.IP_SALT}|${ip}`)).slice(0, 24);
}

function isAdmin(req: Request, env: Env): boolean {
  const k = req.headers.get('X-Admin-Key') ?? '';
  if (!env.ADMIN_KEY || k.length !== env.ADMIN_KEY.length) return false;
  let d = 0;
  for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ env.ADMIN_KEY.charCodeAt(i);
  return d === 0;
}

async function readJson<T>(req: Request, max: number): Promise<T> {
  const len = Number(req.headers.get('Content-Length') ?? '0');
  if (len > max) throw new HttpError(413, 'tooLarge');
  const text = await req.text();
  if (text.length > max) throw new HttpError(413, 'tooLarge');
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, 'badJson');
  }
}

const isId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(s);
const isVer = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(s);

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ------------------------------------------------------------------ 始める
async function start(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ ver?: unknown; player?: unknown }>(req, 2000);
  if (!isVer(body.ver) || !isId(body.player)) throw new HttpError(400, 'bad');
  const ver = body.ver;
  const known = await env.DB.prepare('SELECT 1 AS ok FROM versions WHERE ver = ?').bind(ver).first();
  if (!known && !(env.ALLOW_DEV === '1' && ver === 'dev')) throw new HttpError(409, 'oldVersion');
  const ip = await ipHash(req, env);
  const now = Date.now();
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM runs WHERE ip = ? AND issued_at > ?').bind(ip, now - 3600_000).first<{ n: number }>();
  if ((cnt?.n ?? 0) >= MAX_STARTS_PER_HOUR) throw new HttpError(429, 'tooMany');
  const runId = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  const ticket = { runId, seed, issuedAt: now, ver };
  const token = await signRun(env.RUN_SECRET, ticket);
  await env.DB.prepare('INSERT INTO runs (id, seed, ver, issued_at, ip, status, player) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(runId, seed, ver, now, ip, 'started', body.player).run();
  return json({ ...ticket, token });
}

// ------------------------------------------------------------------ 記録を送る
interface FinishBody {
  token: string;
  name: string;
  player: string;
  meta: { timeMs: number; realMs: number; frames: number; level: number; kills: number; weapon: string; route: string[]; finalHash: string };
  replay: string;
  sha: string;
}

async function finish(req: Request, env: Env, id: string): Promise<Response> {
  const b = await readJson<FinishBody>(req, Math.ceil(MAX_REPLAY * 1.4) + 20_000);
  const row = await env.DB.prepare('SELECT id, seed, ver, issued_at, status, player FROM runs WHERE id = ?').bind(id).first<{ id: string; seed: number; ver: string; issued_at: number; status: string; player: string }>();
  if (!row) throw new HttpError(404, 'noRun');
  if (row.status !== 'started') throw new HttpError(409, 'used');
  const now = Date.now();
  if (now - row.issued_at > TICKET_TTL) throw new HttpError(410, 'expired');
  if (!(await verifyRun(env.RUN_SECRET, { runId: row.id, seed: row.seed, issuedAt: row.issued_at, ver: row.ver }, b.token))) throw new HttpError(403, 'badToken');
  if (b.player !== row.player) throw new HttpError(403, 'badPlayer');
  const name = cleanName(b.name);
  if (!name) throw new HttpError(400, 'badName');
  const m = b.meta;
  const num = (v: unknown, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
  if (!m || !num(m.timeMs, 86400_000) || !num(m.realMs, 86400_000) || !num(m.frames, 20_000_000) || !num(m.level, 100000) || !num(m.kills, 10_000_000)) throw new HttpError(400, 'badMeta');
  if (typeof m.weapon !== 'string' || m.weapon.length > 30 || !Array.isArray(m.route) || m.route.length !== 3 || m.route.some((s) => typeof s !== 'string' || s.length > 20)) throw new HttpError(400, 'badMeta');
  if (typeof m.finalHash !== 'string' || !/^[0-9a-f]{8}$/.test(m.finalHash)) throw new HttpError(400, 'badMeta');
  // 時間のつじつま
  const t = checkTiming({ issuedAt: row.issued_at, now, timeMs: m.timeMs, realMs: m.realMs, frames: m.frames });
  if (!t.ok) {
    await env.DB.prepare('UPDATE runs SET status = ?, note = ?, submitted_at = ? WHERE id = ?').bind('rejected', `timing:${t.reason}`, now, id).run();
    throw new HttpError(422, `timing:${t.reason}`);
  }
  // リプレイ
  if (typeof b.replay !== 'string' || b.replay.length > MAX_REPLAY * 1.4) throw new HttpError(413, 'tooLarge');
  const replay = b64decode(b.replay);
  if (replay.length < 32 || replay[0] !== 0x1f || replay[1] !== 0x8b) throw new HttpError(400, 'badReplay');
  const sha = await sha256hex(replay);
  if (sha !== b.sha) throw new HttpError(400, 'badReplay');
  const k = periodKeys(now);
  await env.DB.prepare(
    `UPDATE runs SET status = 'submitted', name = ?, time_ms = ?, real_ms = ?, frames = ?, level = ?, kills = ?, weapon = ?, route = ?, final_hash = ?,
     submitted_at = ?, day = ?, week = ?, month = ?, replay = ?, replay_size = ?, replay_sha = ? WHERE id = ? AND status = 'started'`,
  )
    .bind(name, Math.round(m.timeMs), Math.round(m.realMs), Math.round(m.frames), Math.round(m.level), Math.round(m.kills), m.weapon, JSON.stringify(m.route), m.finalHash, now, k.day, k.week, k.month, replay, replay.length, sha, id)
    .run();
  const ranks: Record<Period, number | null> = { day: null, week: null, month: null, all: null };
  for (const p of ['day', 'week', 'month', 'all'] as Period[]) ranks[p] = await rankOf(env, p, k, row.player, Math.round(m.timeMs));
  await prune(env, now);
  return json({ ok: true, id, ranks });
}

/** その人の、その期間の順位（自己ベストのとき）。自己ベストでなければ、自己ベストの順位。 */
async function rankOf(env: Env, p: Period, k: ReturnType<typeof periodKeys>, player: string, timeMs: number): Promise<number | null> {
  const where = p === 'all' ? '1 = 1' : `${p} = ?`;
  const args = p === 'all' ? [] : [k[p]];
  const best = await env.DB.prepare(`SELECT MIN(time_ms) AS t FROM runs WHERE status IN ('submitted','verified') AND player = ? AND ${where}`).bind(player, ...args).first<{ t: number | null }>();
  const t = best?.t ?? timeMs;
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM (SELECT player, MIN(time_ms) AS t FROM runs WHERE status IN ('submitted','verified') AND ${where} GROUP BY player) WHERE t < ?`).bind(...args, t).first<{ n: number }>();
  return (r?.n ?? 0) + 1;
}

/** 古い「始めただけ」の行と、ランキングに残らない古いリプレイを消す。 */
async function prune(env: Env, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM runs WHERE status = 'started' AND issued_at < ?").bind(now - 86400_000),
    env.DB.prepare(
      `UPDATE runs SET replay = NULL WHERE replay IS NOT NULL AND submitted_at < ? AND id NOT IN (
        SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY player ORDER BY time_ms, submitted_at) AS rn, time_ms, submitted_at FROM runs WHERE status IN ('submitted','verified'))
        WHERE rn = 1 ORDER BY time_ms, submitted_at LIMIT 100)`,
    ).bind(now - KEEP_REPLAY_MS),
  ]);
}

// ------------------------------------------------------------------ ランキング
async function rankings(req: Request, env: Env): Promise<Response> {
  const u = new URL(req.url);
  const p = (u.searchParams.get('period') ?? 'all') as Period;
  if (!['day', 'week', 'month', 'all'].includes(p)) throw new HttpError(400, 'badPeriod');
  const onlyVerified = u.searchParams.get('verified') === '1';
  const k = periodKeys(Date.now());
  const where = (p === 'all' ? '1 = 1' : `${p} = ?`) + (onlyVerified ? " AND status = 'verified'" : " AND status IN ('submitted','verified')");
  const args = p === 'all' ? [] : [k[p]];
  const rows = await env.DB.prepare(
    `SELECT id, name, time_ms, level, kills, weapon, route, submitted_at, status, ver, ok_reports, ng_reports, (replay IS NOT NULL) AS has_replay, player FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY player ORDER BY time_ms, submitted_at) AS rn FROM runs WHERE ${where}
     ) WHERE rn = 1 ORDER BY time_ms, submitted_at LIMIT 100`,
  )
    .bind(...args)
    .all<Record<string, unknown>>();
  const me = u.searchParams.get('player');
  const list = rows.results.map((r, i) => ({
    rank: i + 1,
    id: r.id,
    name: r.name,
    timeMs: r.time_ms,
    level: r.level,
    kills: r.kills,
    weapon: r.weapon,
    route: JSON.parse(String(r.route ?? '[]')),
    at: r.submitted_at,
    verified: r.status === 'verified',
    ver: r.ver,
    reports: { ok: r.ok_reports, ng: r.ng_reports },
    replay: !!r.has_replay,
    mine: !!me && r.player === me,
  }));
  return json({ period: p, key: p === 'all' ? 'all' : k[p], list }, 200, { 'Cache-Control': 'public, max-age=15' });
}

async function replay(env: Env, id: string): Promise<Response> {
  const r = await env.DB.prepare("SELECT replay FROM runs WHERE id = ? AND status IN ('submitted','verified')").bind(id).first<{ replay: ArrayBuffer | number[] | null }>();
  if (!r?.replay) throw new HttpError(404, 'noReplay');
  const bytes = r.replay instanceof ArrayBuffer ? new Uint8Array(r.replay) : new Uint8Array(r.replay);
  return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' } });
}

async function runInfo(env: Env, id: string): Promise<Response> {
  const r = await env.DB.prepare('SELECT id, name, time_ms, real_ms, frames, level, kills, weapon, route, final_hash, submitted_at, status, ver, ok_reports, ng_reports FROM runs WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!r || r.status === 'started') throw new HttpError(404, 'noRun');
  return json({ ...r, route: JSON.parse(String(r.route ?? '[]')) });
}

// ------------------------------------------------------------------ 検証
async function verify(req: Request, env: Env, id: string): Promise<Response> {
  const b = await readJson<{ ok?: unknown; hash?: unknown; player?: unknown; realMs?: unknown; frames?: unknown }>(req, 2000);
  const row = await env.DB.prepare('SELECT status, final_hash, real_ms, frames FROM runs WHERE id = ?').bind(id).first<{ status: string; final_hash: string; real_ms: number; frames: number }>();
  if (!row || row.status === 'started') throw new HttpError(404, 'noRun');
  // 再生した結果と、送られた記録（指紋・実時間・フレーム数）が合っているか
  const ok = b.ok === true && b.hash === row.final_hash && b.frames === row.frames && typeof b.realMs === 'number' && Math.abs(b.realMs - row.real_ms) <= 2;
  if (isAdmin(req, env)) {
    await env.DB.prepare('UPDATE runs SET status = ?, note = ? WHERE id = ?').bind(ok ? 'verified' : 'rejected', ok ? 'admin:ok' : `admin:ng:${String(b.hash)}`, id).run();
    return json({ ok, status: ok ? 'verified' : 'rejected' });
  }
  if (!isId(b.player)) throw new HttpError(400, 'bad');
  const reporter = `${await ipHash(req, env)}:${b.player}`;
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO reports (run_id, reporter, ok, at) VALUES (?, ?, ?, ?)').bind(id, reporter, ok ? 1 : 0, Date.now()),
    env.DB.prepare('UPDATE runs SET ok_reports = (SELECT COUNT(*) FROM reports WHERE run_id = ? AND ok = 1), ng_reports = (SELECT COUNT(*) FROM reports WHERE run_id = ? AND ok = 0) WHERE id = ?').bind(id, id, id),
  ]);
  return json({ ok });
}

// ------------------------------------------------------------------ 管理者
async function admin(req: Request, env: Env, path: string): Promise<Response> {
  if (!isAdmin(req, env)) throw new HttpError(403, 'admin');
  if (path === '/api/admin/versions' && req.method === 'POST') {
    const b = await readJson<{ ver?: unknown }>(req, 500);
    if (!isVer(b.ver)) throw new HttpError(400, 'bad');
    await env.DB.prepare('INSERT OR IGNORE INTO versions (ver, added_at) VALUES (?, ?)').bind(b.ver, Date.now()).run();
    return json({ ok: true, ver: b.ver });
  }
  if (path === '/api/admin/pending' && req.method === 'GET') {
    const rows = await env.DB.prepare("SELECT id, name, time_ms, ver, submitted_at, ng_reports FROM runs WHERE status = 'submitted' AND replay IS NOT NULL ORDER BY time_ms LIMIT 200").all();
    return json({ list: rows.results });
  }
  const del = /^\/api\/admin\/runs\/([A-Za-z0-9_-]{8,64})$/.exec(path);
  if (del && req.method === 'DELETE') {
    await env.DB.prepare("UPDATE runs SET status = 'rejected', note = 'admin:deleted' WHERE id = ?").bind(del[1]).run();
    return json({ ok: true });
  }
  throw new HttpError(404, 'notFound');
}

// ------------------------------------------------------------------ 入口
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const h = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const path = new URL(req.url).pathname;
    try {
      let res: Response;
      let m: RegExpExecArray | null;
      if (path === '/api/health') res = json({ ok: true });
      else if (path === '/api/runs/start' && req.method === 'POST') res = await start(req, env);
      else if ((m = /^\/api\/runs\/([A-Za-z0-9_-]{8,64})\/finish$/.exec(path)) && req.method === 'POST') res = await finish(req, env, m[1]);
      else if ((m = /^\/api\/runs\/([A-Za-z0-9_-]{8,64})\/verify$/.exec(path)) && req.method === 'POST') res = await verify(req, env, m[1]);
      else if ((m = /^\/api\/runs\/([A-Za-z0-9_-]{8,64})\/replay$/.exec(path)) && req.method === 'GET') res = await replay(env, m[1]);
      else if ((m = /^\/api\/runs\/([A-Za-z0-9_-]{8,64})$/.exec(path)) && req.method === 'GET') res = await runInfo(env, m[1]);
      else if (path === '/api/rankings' && req.method === 'GET') res = await rankings(req, env);
      else if (path.startsWith('/api/admin/')) res = await admin(req, env, path);
      else throw new HttpError(404, 'notFound');
      for (const [k, v] of Object.entries(h)) res.headers.set(k, v);
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ ok: false, error: e.code }, e.status, h);
      console.error(e);
      return json({ ok: false, error: 'server' }, 500, h);
    }
  },
};
