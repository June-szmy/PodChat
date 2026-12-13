// 产出可分发的 dist/：把服务端打成一个 js，前端产物已在 dist/web
// DESIGN §2.5：只发 dist/ + package.json + 依赖清单，不 vendored node_modules
//
// Created by Zhili
// Executive Produced by June
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'dist');

fs.mkdirSync(OUT, { recursive: true });

// 1) 服务端 → dist/server.js（ESM，node 内置模块留 external）
await build({
  entryPoints: [path.join(ROOT, 'apps/server/src/main.ts')],
  outfile: path.join(OUT, 'server.js'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: false,
  minify: false,
  // 运行时依赖 external，靠对方的 npm ci --omit=dev 装上
  external: ['fastify', 'ws', 'zod', 'undici'],
  banner: {
    /**
     * ★ 别名成 `__createRequire`：v0.17.2 起 `core/pdftext.ts` 自己也 `import { createRequire }`，
     *   而 banner 是**打包后拼在文件头**的 —— 两处同名会直接 `SyntaxError: Identifier
     *   'createRequire' has already been declared`（dist 起不来，tsx 却一切正常）。
     *   验收全跑 tsx，只有 dist 冒烟能抓到这一类。
     */
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'info',
});

// 2) schema*.sql 要跟着 dist 走（编译后从 dist/ 读；readSql 找不到会静默返回 ''）
// ★ 2026-11-20 修的真 bug：这里以前只拷 schema.sql，于是 **dist 模式下 v2/v3 的表压根没建**
//   （readSql 抛错被 catch 成空串 —— 开发期用 tsx 读 src/db/ 所以永远看不出来）。
//   症状：dist 服务里 reflect_state / memory_revisions / cost_ledger 全不存在，
//   反思与成本账本一写就报 no such table。验收脚本都跑 tsx，所以 12 套全绿也没抓到它。
const dbDir = path.join(ROOT, 'apps/server/src/db');
for (const f of fs.readdirSync(dbDir).filter((n) => /^schema.*\.sql$/.test(n))) {
  fs.copyFileSync(path.join(dbDir, f), path.join(OUT, f));
  console.log(`[build-dist] schema: ${f}`);
}

// 2.5) 预设表情包（2026-12-01）：随 dist 走，首次启动 seed 导入
const presetDir = path.join(ROOT, 'assets', 'preset-stickers');
if (fs.existsSync(path.join(presetDir, 'manifest.json'))) {
  fs.cpSync(presetDir, path.join(OUT, 'assets', 'preset-stickers'), { recursive: true });
  console.log('[build-dist] assets: preset-stickers');
}

// 3) 依赖清单 deps.json（人读：包名/版本/用途/许可证）
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const purpose = {
  fastify: 'HTTP 服务与路由',
  ws: 'WebSocket（流式与状态推送）',
  zod: '入参校验（预留）',
  undici: '统一出站 HTTP 客户端与 ProxyAgent',
};
const deps = [];
for (const name of Object.keys(pkg.dependencies ?? {})) {
  let info = { version: 'unknown', license: 'unknown' };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8'));
    info = { version: j.version, license: j.license ?? 'unknown' };
  } catch {
    /* ignore */
  }
  deps.push({ name, version: info.version, license: info.license, purpose: purpose[name] ?? '' });
}
fs.writeFileSync(
  path.join(OUT, 'deps.json'),
  JSON.stringify(
    {
      app: 'podchat',
      version: pkg.version,
      generatedAt: new Date().toISOString(),
      node: '>=24',
      runtimeDependencies: deps,
      note: '本包不含 node_modules，也不含任何密钥/数据。对方执行 npm ci --omit=dev 后 node dist/server.js 即可。',
    },
    null,
    2,
  ),
  'utf8',
);

console.log('\n[build-dist] dist/server.js + dist/web + dist/deps.json 就绪');
console.log('[build-dist] 分发：dist/ + package.json + package-lock.json + README.md');
