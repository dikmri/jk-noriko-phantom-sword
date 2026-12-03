-- スピードアタックのランキング（Cloudflare D1）
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,            -- サーバーが決めた番号
  seed INTEGER NOT NULL,          -- サーバーが決めた乱数の種
  ver TEXT NOT NULL,              -- ゲームの版
  issued_at INTEGER NOT NULL,     -- 始めるときの券を出した時刻（ミリ秒）
  ip TEXT NOT NULL,               -- 送った人の IP の要約（そのままは残さない）
  status TEXT NOT NULL,           -- started / submitted / verified / rejected
  player TEXT,                    -- 遊んだ人の番号（端末ごと）
  name TEXT,
  time_ms INTEGER,                -- スコア（ゲーム内の時間）
  real_ms INTEGER,                -- 記録した実時間
  frames INTEGER,
  level INTEGER,
  kills INTEGER,
  weapon TEXT,
  route TEXT,                     -- 回ったステージ（JSON）
  final_hash TEXT,
  submitted_at INTEGER,
  day TEXT, week TEXT, month TEXT, -- 日本時間の区切り
  replay BLOB,                    -- gzip したリプレイ
  replay_size INTEGER,
  replay_sha TEXT,
  ok_reports INTEGER NOT NULL DEFAULT 0,
  ng_reports INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE INDEX IF NOT EXISTS runs_all ON runs(status, time_ms);
CREATE INDEX IF NOT EXISTS runs_day ON runs(day, status, time_ms);
CREATE INDEX IF NOT EXISTS runs_week ON runs(week, status, time_ms);
CREATE INDEX IF NOT EXISTS runs_month ON runs(month, status, time_ms);
CREATE INDEX IF NOT EXISTS runs_ip ON runs(ip, issued_at);

-- 再生して確かめた結果の報告（見た人ごとに 1 つ）
CREATE TABLE IF NOT EXISTS reports (
  run_id TEXT NOT NULL,
  reporter TEXT NOT NULL,
  ok INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (run_id, reporter)
);

-- ランキングに載せてよいゲームの版（公開するたびに登録する）
CREATE TABLE IF NOT EXISTS versions (
  ver TEXT PRIMARY KEY,
  added_at INTEGER NOT NULL
);
