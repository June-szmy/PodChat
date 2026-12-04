// v0.18.1 验收 · 工作区抽屉（目录树接口 + 接线）
//
// 盯四件事：
//   ① 只列**一层**（不递归）；单目录 500 上限；过滤 `.trash` / 隐藏项；
//   ② `root=self` 必须带 agent（不猜归属）；
//   ③ 三个根的配额口径分开（self 有配额，shared 只报用量，extra 是挂载点）；
//   ④ 界面接线：右栏两个页签、手机抽屉也有、点目录走抽屉、**抽屉里没有写入口**。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-workbench.mjs
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'workbench-data');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.DATA_DIR = DATA;

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
async function ready(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return false;
}

console.log('\n=== v0.18.1 验收：工作区抽屉 ===\n');
if (!(await ready())) {
  console.log('[启动失败]\n' + out.slice(-2500));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const prov = (await api('/api/providers', { method: 'POST', body: JSON.stringify({ label: '假端点', kind: 'openai-compat', base_url: 'http://127.0.0.1:1', api_key: 'sk-x' }) })).body;
const ag = (await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '抽屉员', handle: 'drawer', persona: 't', provider_id: prov.id, model_id: 'fake' }) })).body;
const agentDir = path.join(DATA, 'files', 'agents', ag.id);
fs.mkdirSync(path.join(agentDir, 'notes'), { recursive: true });
fs.writeFileSync(path.join(agentDir, 'plan.md'), '根目录文件\n');
fs.writeFileSync(path.join(agentDir, 'notes', 'a.md'), '子目录文件\n');
fs.mkdirSync(path.join(agentDir, '.trash'), { recursive: true });
fs.writeFileSync(path.join(agentDir, '.trash', 'deleted.md'), '回收站\n');
fs.writeFileSync(path.join(agentDir, '.hidden'), '隐藏\n');
fs.mkdirSync(path.join(DATA, 'files', 'shared'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'files', 'shared', '公开.md'), 'shared\n');

console.log('--- ① 目录树接口 ---');
const noAgent = await api('/api/files/tree?root=self');
ok('★★ root=self 不带 agent → 400（不猜归属）', noAgent.status === 400, `${noAgent.status}`);
const lv1 = await api(`/api/files/tree?root=self&agent=${ag.id}`);
ok('列根目录', lv1.status === 200 && lv1.body.entries.some((e) => e.name === 'plan.md') && lv1.body.entries.some((e) => e.name === 'notes' && e.kind === 'dir'), JSON.stringify(lv1.body.entries?.map((e) => e.name)));
ok('★★ 只列一层（notes/a.md 不在根目录条目里）', !lv1.body.entries.some((e) => e.name === 'a.md'), '');
const lv2 = await api(`/api/files/tree?root=self&agent=${ag.id}&dir=notes`);
ok('点进子目录能列出下一层', lv2.status === 200 && lv2.body.entries.some((e) => e.name === 'a.md'), '');
ok('★★ 过滤 .trash / 隐藏项', !lv1.body.entries.some((e) => e.name === '.trash' || e.name.startsWith('.')), JSON.stringify(lv1.body.entries?.map((e) => e.name)));
ok('★ 配额口径：self 给 usage + quota', lv1.body.usage?.files >= 2 && lv1.body.quota?.bytes === 100 * 1024 * 1024, JSON.stringify(lv1.body.quota));

const shared = await api('/api/files/tree?root=shared');
ok('shared 根能列', shared.status === 200 && shared.body.entries.some((e) => e.name === '公开.md'), '');
ok('★ shared 给用量、不给配额（没有上限）', !!shared.body.usage && !shared.body.quota, JSON.stringify(shared.body.usage));
const extra = await api('/api/files/tree?root=extra');
ok('extra 没挂载 → 空列表（不是 500）', extra.status === 200 && Array.isArray(extra.body.entries) && extra.body.entries.length === 0, JSON.stringify(extra.body).slice(0, 80));
const badRoot = await api('/api/files/tree?root=etc');
ok('非法 root → 400', badRoot.status === 400, `${badRoot.status}`);
const badAgent = await api('/api/files/tree?root=self&agent=nope');
ok('不存在的 agent → 400', badAgent.status === 400, `${badAgent.status}`);
const trav = await api(`/api/files/tree?root=self&agent=${ag.id}&dir=${encodeURIComponent('../..')}`);
ok('★ 目录穿越被拒（走同一套沙盒）', trav.status >= 400, `${trav.status}`);

// 500 上限
const manyDir = path.join(agentDir, 'many');
fs.mkdirSync(manyDir, { recursive: true });
for (let i = 0; i < 510; i++) fs.writeFileSync(path.join(manyDir, `f${i}.md`), `x${i}`);
const cap = await api(`/api/files/tree?root=self&agent=${ag.id}&dir=many&limit=500`);
ok('★★ 单目录 500 上限 + truncated', cap.status === 200 && cap.body.entries.length === 500 && cap.body.truncated === true && cap.body.total === 510, `${cap.body.entries?.length}/${cap.body.total} trunc=${cap.body.truncated}`);

console.log('\n--- ② 界面接线（源码断言）---');
// ★ v0.21.9：成员/文件两个页签搬进 SideRail（右栏只剩宿主），抽屉也复用 SideRail
const rp = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'RightPanel.tsx'), 'utf8');
const railSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'SideRail.tsx'), 'utf8');
const fp = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'FilesPanel.tsx'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'App.tsx'), 'utf8');
const apiSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'api.ts'), 'utf8');
ok('★ 右栏有「成员 / 文件」两个页签', railSrc.includes('成员') && railSrc.includes('文件') && railSrc.includes('FilesPanel'), '');
/**
 * ★ 2026-11-26：`MobileMembersDrawer` 里那个 `<SideRail />` 多了 `inSheet` 属性
 *   （窄屏 sheet 用「✕ 关闭」语义，桌面用「收起」语义）。断言跟着放宽到
 *   「只要还是同一个 SideRail 组件」—— 它验的本来就是「一份层级逻辑复用两处」。
 */
ok('★ 手机抽屉也能切到文件', /MobileMembersDrawer[\s\S]*<SideRail(\s+inSheet)?\s*\/>/.test(app) && railSrc.includes('FilesPanel'), '');
ok('★ 抽屉调 api.fileTree（不是自己拼）', /api\s*\.\s*fileTree\s*\(/.test(fp), '');
ok('★ api.ts 有 /api/files/tree', /\/api\/files\/tree/.test(apiSrc), '');
ok('★★ 抽屉是只读的（没有上传 / 删除 / 改名调用）', !/api\.(sharedUpload|sharedDelete|updateFile|upload\()/.test(fp) && !fp.includes('method: \'DELETE\''), '');
ok('★ 「插入输入框」真的走 store.injectComposer', fp.includes('injectComposer('), '');
ok('★ 目录 chip 点开走 focusFiles（抽屉定位）', fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'FileChip.tsx'), 'utf8').includes('focusFiles('), '');

child.kill('SIGTERM');
await sleep(300);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
const pass = results.filter(Boolean).length;
console.log(`\n工作区抽屉：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
