import { defineConfig, type Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const logDir = path.join(projectRoot, 'logs');
const logFile = path.join(logDir, 'game.log');

/** ブラウザから POST されたログ行を ./logs/game.log へ追記する。 */
function fileLogPlugin(): Plugin {
  const handler = (req: any, res: any) => {
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      try {
        fs.mkdirSync(logDir, { recursive: true });
        fs.appendFileSync(logFile, body.endsWith('\n') ? body : body + '\n', 'utf8');
        res.statusCode = 204;
      } catch (e) {
        res.statusCode = 500;
      }
      res.end();
    });
  };
  return {
    name: 'file-log',
    configureServer(server) {
      server.middlewares.use('/__log', handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/__log', handler);
    },
  };
}

/** ゲームの版: ビルドしたときのコミット（変更が残っていれば -dirty を付ける）。開発サーバーでは dev */
function buildVer(command: string): string {
  if (command !== 'build') return 'dev';
  try {
    const rev = execSync('git rev-parse --short=10 HEAD', { cwd: projectRoot }).toString().trim();
    const dirty = execSync('git status --porcelain -- src index.html public', { cwd: projectRoot }).toString().trim();
    return dirty ? `${rev}-dirty` : rev;
  } catch {
    return 'unknown';
  }
}

export default defineConfig(({ command }) => ({
  define: { __BUILD_VER__: JSON.stringify(buildVer(command)) },
  // ビルドは相対パスにする（GitHub Pages の https://<user>.github.io/<リポジトリ>/ でも、そのまま動くように）
  base: command === 'build' ? './' : '/',
  plugins: [fileLogPlugin()],
  cacheDir: path.join(projectRoot, 'runtime', 'vite-cache'),
  // runtime/（モデルの元データ・Python の環境・Whisper のモデル）・ビルド・ログは見張らない
  server: { port: 5183, strictPort: false, host: '127.0.0.1', watch: { ignored: ['**/runtime/**', '**/build/**', '**/logs/**'] } },
  preview: { port: 5184, host: '127.0.0.1' },
  build: {
    outDir: 'build',
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
    // 入口は 2 つ: ゲーム（index.html）と、スキル相性図（tools/skillmap/ に出る）
    rolldownOptions: {
      input: {
        main: path.join(projectRoot, 'index.html'),
        skillmap: path.join(projectRoot, 'tools', 'skillmap', 'index.html'),
      },
    },
  },
}));
