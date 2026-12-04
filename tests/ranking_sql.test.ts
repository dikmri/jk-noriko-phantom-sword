import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pruneReplaySql, rankingSql, rankOfSql, runFilter } from '../server/src/logic';

const schema = readFileSync(join(import.meta.dir, '..', 'server', 'schema.sql'), 'utf8');
const keys = { day: '2026-12-04', week: '2026-11-30', month: '2026-12' };
let db: Database;
let n = 0;

function addRun(player: string, timeMs: number, submittedAt: number, o: { status?: string; day?: string; replay?: boolean } = {}): string {
  const id = `r${++n}`;
  db.prepare(
    `INSERT INTO runs (id, seed, ver, issued_at, ip, status, player, name, time_ms, submitted_at, day, week, month, replay)
     VALUES (?, 1, 'v1', 0, 'ip', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, o.status ?? 'submitted', player, player.toUpperCase(), timeMs, submittedAt, o.day ?? keys.day, keys.week, keys.month, o.replay ? new Uint8Array([1, 2, 3]) : null);
  return id;
}

function list(p: 'day' | 'all', onlyVerified = false): { id: string; player: string; time_ms: number }[] {
  const f = runFilter(p, keys, onlyVerified);
  return db.prepare(rankingSql(f.where)).all(...f.args) as { id: string; player: string; time_ms: number }[];
}

function rankOf(p: 'day' | 'all', timeMs: number, submittedAt: number): number {
  const f = runFilter(p, keys, false);
  const r = db.prepare(rankOfSql(f.where)).get(...f.args, timeMs, timeMs, submittedAt) as { n: number };
  return r.n + 1;
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(schema);
  n = 0;
});

describe('ランキングの一覧', () => {
  test('同じ人が 3 回入賞したら、1・2・3 位が全部その人になる', () => {
    addRun('a', 120_000, 3);
    addRun('a', 100_000, 1);
    addRun('a', 110_000, 2);
    expect(list('all').map((r) => [r.player, r.time_ms])).toEqual([
      ['a', 100_000],
      ['a', 110_000],
      ['a', 120_000],
    ]);
  });
  test('ほかの人の記録とは、タイム順に混ざる', () => {
    addRun('a', 100_000, 1);
    addRun('b', 105_000, 2);
    addRun('a', 110_000, 3);
    expect(list('all').map((r) => r.player)).toEqual(['a', 'b', 'a']);
  });
  test('同じタイムなら、先に送った記録が上', () => {
    const late = addRun('a', 100_000, 9);
    const early = addRun('b', 100_000, 2);
    expect(list('all').map((r) => r.id)).toEqual([early, late]);
  });
  test('期間・状態で絞り込む（始めただけ・却下は載せない）', () => {
    addRun('a', 100_000, 1, { day: '2026-12-03' });
    const today = addRun('a', 130_000, 2);
    addRun('b', 90_000, 3, { status: 'rejected' });
    addRun('c', 95_000, 4, { status: 'started' });
    const ok = addRun('d', 140_000, 5, { status: 'verified' });
    expect(list('day').map((r) => r.id)).toEqual([today, ok]);
    expect(list('all', true).map((r) => r.id)).toEqual([ok]);
  });
  test('上から 100 件まで', () => {
    for (let i = 0; i < 105; i++) addRun('a', 100_000 + i, i);
    expect(list('all').length).toBe(100);
  });
});

describe('送った記録の順位', () => {
  test('自己ベストでなくても、その記録自身の順位を返す', () => {
    addRun('a', 100_000, 1);
    addRun('a', 110_000, 2);
    addRun('a', 120_000, 3);
    expect(rankOf('all', 120_000, 3)).toBe(3);
    expect(rankOf('all', 110_000, 2)).toBe(2);
  });
  test('同じタイムなら、先に送った記録より下', () => {
    addRun('b', 100_000, 1);
    addRun('a', 100_000, 5);
    expect(rankOf('all', 100_000, 5)).toBe(2);
  });
});

describe('古いリプレイの片付け', () => {
  test('全体の上位 100 件のリプレイは、同じ人の記録でも残す', () => {
    for (let i = 0; i < 102; i++) addRun('a', 100_000 + i, i, { replay: true });
    db.prepare(pruneReplaySql()).run(1_000_000);
    const kept = db.prepare('SELECT time_ms FROM runs WHERE replay IS NOT NULL ORDER BY time_ms').all() as { time_ms: number }[];
    expect(kept.length).toBe(100);
    expect(kept[99].time_ms).toBe(100_099);
  });
  test('新しい記録のリプレイは、順位に関係なく残す', () => {
    for (let i = 0; i < 102; i++) addRun('a', 100_000 + i, 2_000_000 + i, { replay: true });
    db.prepare(pruneReplaySql()).run(1_000_000);
    expect((db.prepare('SELECT COUNT(*) AS c FROM runs WHERE replay IS NOT NULL').get() as { c: number }).c).toBe(102);
  });
});
