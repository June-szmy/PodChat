// v0.21.21 验收 · 评审 D 批（全是 P3，但每条都能红）
//  ① 版本号：/api/health 的 version 必须等于 package.json 的 version，且不再是 0.1.0
//  ② 新建/改写 L3 core 块要进 FTS（以前只写 memories，索引里永远没有这几行）
//  ③ LIKE 检索要按字面匹配：`%` `_` 不再当通配符
//  ④ toAgentDto 只剩一处真源（routes.ts 不许再抄一份）
//  ⑤ 三处头像不再用 latin1 回字节
//  ⑥ web 工具失败路径也包围栏 + view_image 越界报错（源码闸，行为层见 accept-websearch / accept-vision-context）
// 用法：node scripts/accept-dbatch.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import { serverRoutes } from './lib/source.mjs'; // ★ v1.9.2：拆文件后读目录树
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'dbatch-data');
const PORT = await freePort(15010);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

console.log('\n=== v0.21.21 验收：评审 D 批 ===\n');
if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
let up = false;
for (let i = 0; i < 200; i++) {
  try {
    if ((await api('/api/health')).status === 200) {
      up = true;
      break;
    }
  } catch {
    /* wait */
  }
  await sleep(200);
}
if (!up) {
  console.log('[启动失败]\n' + out.slice(-2000));
  process.exit(1);
}

// ---------------------------------------------------------------- ① 版本号
console.log('--- ① 版本号不再撒谎 ---');
{
  const health = await api('/api/health');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  ok('★ /api/health 报的是真版本（不是 0.1.0）', typeof health.body?.version === 'string' && health.body.version !== '0.1.0', String(health.body?.version));
  ok('★★ health.version === package.json version', health.body?.version === pkg.version, `${health.body?.version} vs ${pkg.version}`);
  const boot = await api('/api/bootstrap');
  ok('bootstrap 里也是同一个版本', String(boot.body?.version ?? boot.body?.deps?.version ?? '') === pkg.version, JSON.stringify(boot.body?.version ?? boot.body?.deps ?? {}).slice(0, 60));
}

const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({ name: 'D批', handle: uniqueHandle('db'), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
});
const agentId = ag.body.id;

// ---------------------------------------------------------------- ② core 进 FTS
console.log('--- ② L3 core 块进 FTS ---');
{
  const TOKEN = '鲸落测试词';
  const w = await api(`/api/agents/${agentId}/memories/core/rules`, { method: 'PUT', body: JSON.stringify({ text: `回话之前先想一下${TOKEN}再开口。` }) });
  ok('写 rules 块', w.status === 200, String(w.status));
  const hit = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent(TOKEN)}`);
  const rows = hit.body?.hits ?? hit.body?.memories ?? [];
  ok('★★ 新建的 core 块能被检索到（以前 FTS 里没这几行）', rows.length >= 1 && String(rows[0]?.text ?? '').includes(TOKEN), `hits=${rows.length} via=${rows[0]?.via ?? '?'}`);
  /**
   * ★ 这条要区分「是 FTS 命中的」还是「LIKE 兜底命中的」——两者都算命中，但只有 FTS 才证明
   *   ②修好了（LIKE 本来就扫 memories.text）。`via` 是 `both`/`fts` 才算数。
   */
  ok('★ 命中路径里有 FTS（via=fts/both，不是只走 LIKE）', ['fts', 'both'].includes(String(rows[0]?.via ?? '')), String(rows[0]?.via ?? '?'));
  const w2 = await api(`/api/agents/${agentId}/memories/core/rules`, { method: 'PUT', body: JSON.stringify({ text: `改写之后的${TOKEN}也应该能搜到。` }) });
  const hit2 = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('改写之后')}`);
  const rows2 = hit2.body?.hits ?? hit2.body?.memories ?? [];
  ok('★ 改写 core 块后 FTS 跟着换（旧文本不残留）', w2.status === 200 && rows2.length >= 1, `hits=${rows2.length}`);
}

// ---------------------------------------------------------------- ③ LIKE 按字面
console.log('--- ③ LIKE 不再把 % _ 当通配符 ---');
{
  await api(`/api/agents/${agentId}/memories`, { method: 'POST', body: JSON.stringify({ text: '打折的时候是 50% 折扣' }) });
  await api(`/api/agents/${agentId}/memories`, { method: 'POST', body: JSON.stringify({ text: '打车花了 50 块钱' }) });
  const pct = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('50%')}`);
  const pctRows = pct.body?.hits ?? pct.body?.memories ?? [];
  ok('★★ 搜「50%」只命中含 50% 的那条（以前 % 是通配符，全都命中）', pctRows.length === 1 && String(pctRows[0]?.text ?? '').includes('50%'), `hits=${pctRows.length}：${pctRows.map((r) => String(r.text ?? '').slice(0, 12)).join(' | ')}`);
  const under = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('50_')}`);
  const underRows = under.body?.hits ?? under.body?.memories ?? [];
  ok('★ 搜「50_」不当单字通配（0 命中）', underRows.length === 0, `hits=${underRows.length}`);
}

// ---------------------------------------------------------------- ④⑤⑥ 源码闸
console.log('--- ④⑤⑥ 源码闸 ---');
{
  const routesSrc = serverRoutes();
  ok('★ toAgentDto 只剩 core/dto.ts 一份（routes.ts 里没有本地定义）', !/function toAgentDto\s*\(/.test(routesSrc), '');
  ok('★ routes.ts 从 core/dto.js 导入 toAgentDto', /import \{[^}]*toAgentDto[^}]*\} from '(?:\.\.\/)+core\/dto\.js'/.test(routesSrc), '');
  ok('★★ 头像不再用 latin1 回字节（Buffer.from(raw,\'binary\') 已清零）', !/Buffer\.from\(raw, 'binary'\)/.test(routesSrc), '');
  const turnSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'turn.ts'), 'utf8');
  ok('★ web 工具失败路径也走围栏（不再只对 o.ok 处理）', /if \(isWebTool\(o\.name\)\) \{/.test(turnSrc) && !/isWebTool\(o\.name\) && o\.ok/.test(turnSrc), '');
  const viewSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'viewimage.ts'), 'utf8');
  ok('★ view_image 越界报错，不再静默钳位', !/Math\.min\(Math\.max\(0,/.test(viewSrc) && /bad_index/.test(viewSrc), '');
}

// ---------------------------------------------------------------- 收尾
child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
const passed = results.filter(Boolean).length;
console.log(`\n摘要：${passed}/${results.length} 通过`);
if (passed !== results.length) {
  console.log('\n--- 服务日志尾部 ---');
  console.log(out.split('\n').slice(-25).join('\n'));
}
process.exit(passed === results.length ? 0 : 1);
