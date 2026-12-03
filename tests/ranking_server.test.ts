import { describe, expect, test } from 'bun:test';
import { checkTiming, cleanName, originAllowed, periodKeys, signRun, verifyRun } from '../server/src/logic';

describe('ランキングの期間（日本時間）', () => {
  test('日・週（月曜始まり）・月の区切りは日本時間で決まる', () => {
    // 2026-12-01 15:30 UTC = 2026-12-02 00:30 JST（水曜）
    const k = periodKeys(Date.UTC(2026, 11, 1, 15, 30));
    expect(k.day).toBe('2026-12-02');
    expect(k.week).toBe('2026-11-30');
    expect(k.month).toBe('2026-12');
  });
  test('日曜の夜は、その週の月曜に属する', () => {
    // 2026-12-06 14:00 UTC = 2026-12-06 23:00 JST（日曜）
    expect(periodKeys(Date.UTC(2026, 11, 6, 14, 0)).week).toBe('2026-11-30');
    // 2026-12-06 15:00 UTC = 2026-12-07 00:00 JST（月曜）
    expect(periodKeys(Date.UTC(2026, 11, 6, 15, 0)).week).toBe('2026-12-07');
  });
});

describe('名前', () => {
  test('前後の空白を取り、12 文字まで', () => {
    expect(cleanName('  ノリコ  ')).toBe('ノリコ');
    expect(cleanName('あいうえおかきくけこさしすせそ')).toBe('あいうえおかきくけこさし');
  });
  test('空・制御文字だけの名前は使えない', () => {
    expect(cleanName('')).toBeNull();
    expect(cleanName('   ')).toBeNull();
    expect(cleanName('\u0000\u0007')).toBeNull();
    expect(cleanName('a‮b')).toBe('ab');
  });
});

describe('時間の検査', () => {
  const base = { issuedAt: 1_000_000, timeMs: 600_000, realMs: 700_000, frames: 700 * 144 };
  test('ふつうに遊んだ記録は通る', () => {
    expect(checkTiming({ ...base, now: base.issuedAt + 712_000 }).ok).toBe(true);
  });
  test('ゲーム内の時間が、記録した実時間より長いのはおかしい', () => {
    expect(checkTiming({ ...base, timeMs: 800_000, now: base.issuedAt + 812_000 }).reason).toBe('game>real');
  });
  test('記録した実時間が、サーバーで実際に過ぎた時間より長い（速度を上げる道具）', () => {
    expect(checkTiming({ ...base, now: base.issuedAt + 600_000 }).reason).toBe('real>wall');
  });
  test('サーバーで過ぎた時間が、記録した実時間よりずっと長い（画面を離れた・時間を遅くする道具）', () => {
    expect(checkTiming({ ...base, now: base.issuedAt + 900_000 }).reason).toBe('wall>>real');
  });
  test('1 秒あたりの描いた回数が多すぎる', () => {
    expect(checkTiming({ ...base, frames: 700 * 700, now: base.issuedAt + 712_000 }).reason).toBe('fps');
  });
  test('短すぎるクリア時間は通らない', () => {
    expect(checkTiming({ ...base, timeMs: 30_000, realMs: 31_000, frames: 31 * 144, now: base.issuedAt + 35_000 }).reason).toBe('tooFast');
  });
});

describe('始めるときの券', () => {
  test('同じ内容なら通り、どれか 1 つでも変えると通らない', async () => {
    const run = { runId: 'r1', seed: 12345, issuedAt: 1700000000000, ver: 'abc123' };
    const t = await signRun('secret-key', run);
    expect(await verifyRun('secret-key', run, t)).toBe(true);
    expect(await verifyRun('secret-key', { ...run, seed: 12346 }, t)).toBe(false);
    expect(await verifyRun('secret-key', { ...run, ver: 'x' }, t)).toBe(false);
    expect(await verifyRun('other-key', run, t)).toBe(false);
    expect(await verifyRun('secret-key', run, t.slice(0, -2) + 'AA')).toBe(false);
  });
});

describe('接続を許可する相手（CORS）', () => {
  const list = 'https://dikmri.github.io,http://localhost:5183,http://127.0.0.1:5183';
  test('一覧にある相手は、本番でも許可する', () => {
    expect(originAllowed('https://dikmri.github.io', list, false)).toBe(true);
    expect(originAllowed('http://127.0.0.1:5183', list, false)).toBe(true);
  });
  test('本番では、一覧にない番号の手元の相手を許可しない', () => {
    expect(originAllowed('http://127.0.0.1:5184', list, false)).toBe(false);
    expect(originAllowed('https://evil.example', list, false)).toBe(false);
  });
  test('手元のサーバーでは、自分の PC のどの番号からでも許可する（開発サーバーの番号がずれても使える）', () => {
    expect(originAllowed('http://127.0.0.1:5184', list, true)).toBe(true);
    expect(originAllowed('http://localhost:4173', list, true)).toBe(true);
    expect(originAllowed('http://[::1]:5183', list, true)).toBe(true);
  });
  test('手元のサーバーでも、よその相手や形の崩れた相手は許可しない', () => {
    expect(originAllowed('https://evil.example', list, true)).toBe(false);
    expect(originAllowed('http://127.0.0.1.evil.example:5184', list, true)).toBe(false);
    expect(originAllowed('http://localhost:5184/x', list, true)).toBe(false);
    expect(originAllowed('', list, true)).toBe(false);
  });
});
