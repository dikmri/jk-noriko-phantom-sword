/**
 * GitHub Pages へ公開する。
 * 1. ビルドする（ゲームの版 = いまのコミット）
 * 2. いま公開している gh-pages から、これまでの版（v/<版>/）を引き継ぐ
 * 3. 今回のビルドを、いちばん上と v/<版>/ の両方に置く（ランキングのリプレイは、遊んだ版で再生するため）
 * 4. gh-pages 枝へ強制プッシュする
 * 5. ランキングのサーバーに、今回の版を登録する（runtime/admin-key.txt があるとき）
 *
 * 使い方: bun run deploy
 */
import { $ } from 'bun';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const out = join(root, 'build');
const prev = join(root, 'runtime', 'gh-pages-prev');

const origin = (await $`git -C ${root} remote get-url origin`.text()).trim();
const dirty = (await $`git -C ${root} status --porcelain -- src index.html public`.text()).trim();
if (dirty) {
  console.error('ゲームのファイルにコミットしていない変更があります。コミットしてから公開してください（版がずれ、リプレイを再生できなくなるため）。');
  process.exit(1);
}
const ver = (await $`git -C ${root} rev-parse --short=10 HEAD`.text()).trim();

await $`bun run build`.cwd(root);

// これまでの版を引き継ぐ
rmSync(prev, { recursive: true, force: true });
const cloned = await $`git clone -q --depth 1 -b gh-pages ${origin} ${prev}`.nothrow();
if (cloned.exitCode === 0 && existsSync(join(prev, 'v'))) {
  cpSync(join(prev, 'v'), join(out, 'v'), { recursive: true });
}
// 今回の版を v/<版>/ にも置く
const here = join(out, 'v', ver);
mkdirSync(here, { recursive: true });
for (const name of readdirSync(out)) if (name !== 'v') cpSync(join(out, name), join(here, name), { recursive: true });
const kept = readdirSync(join(out, 'v'));
console.log(`残している版: ${kept.length} 個`);

// GitHub Pages の Jekyll 処理を止める（_ で始まるファイルも、そのまま配る）
writeFileSync(join(out, '.nojekyll'), '');
if (existsSync(join(out, '.git'))) rmSync(join(out, '.git'), { recursive: true, force: true });
await $`git init -q -b gh-pages`.cwd(out);
await $`git add -A`.cwd(out);
await $`git commit -q -m ${`公開: ${ver}`}`.cwd(out);
await $`git push -q --force ${origin} gh-pages`.cwd(out);
rmSync(join(out, '.git'), { recursive: true, force: true });
rmSync(prev, { recursive: true, force: true });
console.log(`gh-pages へ公開しました（版 ${ver}）`);

// ランキングのサーバーに版を登録する
const keyFile = join(root, 'runtime', 'admin-key.txt');
const apiSrc = readFileSync(join(root, 'src', 'net', 'api.ts'), 'utf8');
const api = /PROD_API = '([^']+)'/.exec(apiSrc)?.[1];
if (existsSync(keyFile) && api && !api.includes('example')) {
  const res = await fetch(`${api}/api/admin/versions`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': readFileSync(keyFile, 'utf8').trim() }, body: JSON.stringify({ ver }) });
  console.log(res.ok ? `ランキングに版 ${ver} を登録しました` : `ランキングへの版の登録に失敗しました（${res.status}）`);
} else console.log('ランキングへの版の登録は飛ばしました（鍵かサーバーの URL が無い）');
