// v0.21.6 验收 · 三个「前端少一根线」的 bug
//
// 起因（六月 2026-11-24 实测报的三条）：
//   ① 「我切了省电档也看不了图，是不是因为前端没相应设置项？」
//      —— 是。视觉能力下拉框绑的是主档 `draft.model_id`，省电档只有「模型 + 思考等级」，
//         **永远没有办法把省电模型的 `supports_vision` 标成 1** → resolveVisionMode 拿到 unknown
//         → 按「看不了」处理 → 静默退 vlm。看着像省电档不支持识图，其实是没人告诉系统它能看。
//   ② 「红底白字的警告不会随着时间消失，也没有关闭按钮」
//      —— `error` 只是个字符串，全仓只有「出错写入」+「boot 成功置 null」，于是任何报错永远挂在屏幕上。
//   ③ 「每次切会话，原本已经输入的内容就会被清空」
//      —— `Composer` 里明写着「切会话时清空输入」，丢的是用户正在写的东西。
//
// 验什么（纯函数 + 真服务 + 源码接线，三层都要）：
//   · ① 省电档视觉：真走 HTTP 写 `models.supports_vision`，再让 `resolveVisionMode` 判出 self；
//        ★★ 关键一条：**主档的视觉标记得单独存在**，改省电档不能顺手把主档改了（两行不同的模型）
//   · ② 错误条：store 的 setError/clearError 真的动 `errorAt`；组件有计时器 / 悬停暂停 / 关闭按钮；
//        源码里不再有 `{error && <div ...errorBar>}` 那种「永远挂着」的写法
//   · ③ 草稿：draft.ts 的纯函数（空草稿不存、坏 JSON 当没有、只存 text+replyTo）；
//        切会话**不丢**、发送成功才清、失败保留（源码断言 + 真实 localStorage 替身跑一遍）
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-ui-fixes.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：设置页拆成目录后读整棵树
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.DATA_DIR = path.join(ROOT, 'tmp', 'ui-fixes-data');
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n=== v0.21.6 验收：省电档视觉 / 错误条 / 草稿 ===\n');

// ================================================================ ① 省电档视觉能力
console.log('--- ① 省电档模型也能标「能看图」---');

// 纯函数层：把「能看」的三个前提分别拿掉，看 resolveVisionMode 的反应
const { resolveVisionMode } = await import('../apps/server/src/core/visionmode.ts');
const selfCases = [
  { name: '勾了 supports_vision + adapter 支持 → self', args: { mode: 'self', modelCapable: 'yes', adapterSupportsImage: true, vlmReady: false }, want: 'self' },
  { name: 'shows unknown（没勾）→ 退 off（这就是省电档踩的那条）', args: { mode: 'self', modelCapable: 'unknown', adapterSupportsImage: true, vlmReady: false }, want: 'off' },
  { name: 'unknown + 有 VLM → 退 vlm（静默降级，气泡上才看得出）', args: { mode: 'self', modelCapable: 'unknown', adapterSupportsImage: true, vlmReady: true }, want: 'vlm' },
  { name: '勾了但 adapter 不会发图 → 也退（两件事同时成立才算能看）', args: { mode: 'self', modelCapable: 'yes', adapterSupportsImage: false, vlmReady: false }, want: 'off' },
];
for (const c of selfCases) ok(c.name, resolveVisionMode(c.args).effective === c.want, resolveVisionMode(c.args).effective);

// 真服务层：省电档模型与主档模型是**两行** models，写一个不能动另一个
const PORT = await freePort(0);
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
const srv = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'apps/server/src/main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let bootLog = '';
srv.stdout.on('data', (d) => (bootLog += d.toString()));
srv.stderr.on('data', (d) => (bootLog += d.toString()));
let up = false;
for (let i = 0; i < 200; i++) {
  try {
    if ((await api('/api/health')).status === 200) {
      up = true;
      break;
    }
  } catch {
    /* not up */
  }
  await sleep(200);
}
if (!up) {
  console.log('[启动失败]\n' + bootLog.slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

// 造一个 provider + 两个模型（主档 / 省电档），都不填价 —— 只测能力字段
const prov = await api('/api/providers', { method: 'POST', body: JSON.stringify({ label: '价目测试', kind: 'openai-compat', base_url: 'http://127.0.0.1:9', api_key: 'sk-x' }) });
const pid = prov.body.id;
async function setVision(model, v) {
  return api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: pid, model_id: model, supports_vision: v }) });
}
async function visionOf(model) {
  const r = await api(`/api/prices?provider=${pid}`);
  const row = (r.body.prices ?? []).find((p) => p.model_id === model);
  return row?.supports_vision ?? null;
}

await setVision('main-model', true);
await setVision('alt-model', true);
ok('★ 主档模型能标成「支持看图」', (await visionOf('main-model')) === 1, String(await visionOf('main-model')));
ok('★★ 省电档模型也能单独标（这就是修之前缺的那根线）', (await visionOf('alt-model')) === 1, String(await visionOf('alt-model')));

// ★★ 阴性 / 隔离：改省电档不能把主档改掉，反之亦然
await setVision('alt-model', null);
ok('★★ 把省电档改回「未知」**没有**顺手把主档也清掉（两行不同的模型）', (await visionOf('main-model')) === 1 && (await visionOf('alt-model')) === null, `main=${await visionOf('main-model')} alt=${await visionOf('alt-model')}`);
await setVision('main-model', false);
ok('★ 反过来也一样：主档改「不支持」，省电档仍是未知（不是被连带写）', (await visionOf('alt-model')) === null, `alt=${await visionOf('alt-model')}`);

// 只改价不带 supports_vision → 不能把已勾的能力清掉（v0.21.1 的老回归，这里守一条）
await setVision('main-model', true);
await api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: pid, model_id: 'main-model', price_in: 1.5 }) });
ok('★ 只改价不清能力（v0.21.1 的回归，顺带守一条）', (await visionOf('main-model')) === 1, String(await visionOf('main-model')));

srv.kill('SIGTERM');
await sleep(400);

// 前端源码：省电档视觉下拉真的存在，而且绑的是 altModel 不是 draft.model_id
const settingsSrc = settingsTabs();
ok('★★ 设置页有「省电档视觉」下拉（修之前压根没有）', settingsSrc.includes('省电档视觉'), '');
ok('★★ 它读的是 altModel（不是主档 model_id）', /const mid = altModel;/.test(settingsSrc) && /\[draft\?\.provider_id, altModel\]/.test(settingsSrc), '');
ok('★ 只在配了省电档时才显示（没配就没有「省电模型」这回事）', settingsSrc.includes('{altModel && (') || settingsSrc.includes('{altModel &&'), '');
ok('★ 写的是同一个 /api/prices 的 supports_vision（不是另造一套）', (settingsSrc.match(/supports_vision:/g) ?? []).length >= 2, `出现 ${(settingsSrc.match(/supports_vision:/g) ?? []).length} 次`);

// ================================================================ ② 错误条
console.log('\n--- ② 错误条：会自己消失、也能关 ---');
const storeSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/store.ts'), 'utf8');
ok('★★ store 有 setError / clearError（以前只有「写入」和「boot 置 null」）', /setError\(msg\)/.test(storeSrc) && /clearError\(\)/.test(storeSrc), '');
ok('★★ 每次报错都换 errorAt（同一句话连报两次也要重置计时）', /set\(\{ error: msg, errorAt: Date\.now\(\) \}\)/.test(storeSrc), '');
ok('★ clearError 把两个字段一起清', /clearError\(\)\s*\{[\s\S]{0,120}error: null, errorAt: 0/.test(storeSrc), '');
ok('★ 写错的路径都改成走 setError（不再直接 set({error})）', !/set\(\{ error: \(e as Error\)\.message/.test(storeSrc), (storeSrc.match(/set\(\{ error: \(e as Error\)/g) ?? []).length + ' 处还没改');

const errBarSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ErrorBar.tsx'), 'utf8');
ok('★★ 错误条自己计时（ERROR_HOLD_MS）', /ERROR_HOLD_MS\s*=\s*\d+/.test(errBarSrc) && /setTimeout\(/.test(errBarSrc), '');
ok('★★ 鼠标悬停时暂停计时（正在读就别从眼皮底下收走）', /onMouseEnter=\{\(\) => setPaused\(true\)\}/.test(errBarSrc) && /\|\| paused/.test(errBarSrc), '');
ok('★★ 有 × 关闭按钮，点了立刻 clearError', /onClick=\{\(\) => clearError\(\)\}/.test(errBarSrc) && /aria-label="关闭"/.test(errBarSrc), '');
ok('★ 计时器只在组件里（store 里不挂定时器，否则热重载会叠）', !/setTimeout/.test(storeSrc.replace(/\/\*[\s\S]*?\*\//g, '')), '');
ok('★ 淡出动画结束才真清（瞬间消失会让人怀疑自己眼花）', /onAnimationEnd/.test(errBarSrc) && /leaving/.test(errBarSrc), '');

const appSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/App.tsx'), 'utf8');
ok('★★ App 里不再有「error && <div>」那种永远挂着的写法', !/\{error && <div/.test(appSrc) && !/styles\.errorBar/.test(appSrc), '');
ok('★ App 挂的是 <ErrorBar />', /<ErrorBar \/>/.test(appSrc), '');

/**
 * ★★ v1.7.3（六月 2026-12-07）：外部 agent 的档案卡与记忆抽屉都要说明「人设/记忆在外面管」。
 *   以前档案卡只显示「人设（空）」、抽屉打开一片空白，用户会以为记忆坏了。
 */
{
  const rightSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/RightPanel.tsx'), 'utf8');
  const memSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MemoryBody.tsx'), 'utf8');
  ok(
    '★★ 外部 agent 的档案卡不再显示空的「人设」，改成说明（人设/记忆/模型在外部管）',
    /agent\.kind === 'external' \?/.test(rightSrc) && /人设、长期记忆、模型都由外部程序管理/.test(rightSrc),
    '',
  );
  ok(
    '★★ 记忆抽屉对外部 agent 有横幅说明（空白是正常的，不是丢了）',
    /isExternal &&/.test(memSrc) && /由外部程序自己管/.test(memSrc) && /不是记忆丢了/.test(memSrc),
    '',
  );
}

// ================================================================ ③ 草稿
console.log('\n--- ③ 草稿：切会话不丢、发送成功才清 ---');

// 先给 draft.ts 装一个 localStorage 替身（Node 里没有）
const mem = new Map();
globalThis.localStorage = {
  get length() {
    return mem.size;
  },
  key(i) {
    return [...mem.keys()][i] ?? null;
  },
  getItem(k) {
    return mem.has(k) ? mem.get(k) : null;
  },
  setItem(k, v) {
    mem.set(k, String(v));
  },
  removeItem(k) {
    mem.delete(k);
  },
  clear() {
    mem.clear();
  },
};
const draft = await import('../apps/web/src/lib/draft.ts');

ok('★ 空草稿判成「不用存」（写完又删干净就别占 key）', draft.isEmptyDraft({ text: '', replyTo: null }) && !draft.isEmptyDraft({ text: 'x', replyTo: null }), '');
ok('★ 只有引用也算草稿（引用也是一种「写到一半」）', !draft.isEmptyDraft({ text: '', replyTo: 'm1' }), '');
ok('★★ 坏 JSON 一律当没有草稿（localStorage 会被手改 / 旧版本写脏）', draft.parseDraft('{坏') === null && draft.parseDraft('null') === null && draft.parseDraft('123') === null, '');
ok('★ 兼容「只存一段文字」的老格式', draft.parseDraft('"随手一段"')?.text === '随手一段', JSON.stringify(draft.parseDraft('"随手一段"')));

mem.clear();
draft.saveDraft('chatA', { text: '正在写的半句', replyTo: 'm9' });
const round = draft.loadDraft('chatA');
ok('★★ 存进去再读回来一模一样（文字 + 引用都还在）', round?.text === '正在写的半句' && round?.replyTo === 'm9', JSON.stringify(round));
ok('★ 每个会话各存各的（chatB 读不到 chatA 的）', draft.loadDraft('chatB') === null, JSON.stringify(draft.loadDraft('chatB')));
ok('★ listDraftChatIds 能列出还存着草稿的会话', draft.listDraftChatIds().includes('chatA'), JSON.stringify(draft.listDraftChatIds()));

draft.saveDraft('chatA', { text: '', replyTo: null });
ok('★ 存一份空草稿 = 顺手把 key 删掉（不攒垃圾）', mem.size === 0 && draft.loadDraft('chatA') === null, `${mem.size} 个 key`);

mem.clear();
draft.saveDraft('chatA', { text: 'a', replyTo: null });
draft.clearDraft('chatA');
ok('★ clearDraft 真的清掉', draft.loadDraft('chatA') === null && mem.size === 0, '');

// 源码断言：切会话真的不清空了、发送成功才清
const composerSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/Composer.tsx'), 'utf8');
// ★ 断言要在「第一个 useEffect」那段上做，不能全文件搜 `setText('')` ——
//   发送成功后清输入框（doSend 里）本来就该有，那不是 bug。
const switchEffect = composerSrc.slice(composerSrc.indexOf('prevChatRef'), composerSrc.indexOf('prevChatRef') + 2600);
ok('★★ 切会话那个 effect 里不再有 setText(\'\')', !!switchEffect && !/setText\(''\)/.test(switchEffect), switchEffect ? '已切除' : '（没找到那个 effect）');
ok('★★ 切走时立刻把上一份草稿落盘（不靠防抖）', /saveDraft\(prev, \{ text, replyTo: useStore\.getState\(\)\.replyTo \}\)/.test(composerSrc), '');
ok('★★ 切回来把它自己的草稿捞回来', /const d = loadDraft\(activeChatId\)/.test(composerSrc) && /setText\(d\?\.text \?\? ''\)/.test(composerSrc), '');
ok('★★ 打字时防抖落盘（300ms，不是每个键都写）', /setTimeout\(\(\) => saveDraft\(activeChatId, \{ text, replyTo \}\), 300\)/.test(composerSrc), '');
ok('★★ 关页面前再落一次（防抖窗口里切走也不丢）', /beforeunload/.test(composerSrc), '');
ok('★★★ 发送**成功**才清草稿（失败保留 —— 写了一大段因为 413 丢光是最糟的）', /if \(!failed\) \{[\s\S]{0,320}clearDraft\(activeChatId\)/.test(composerSrc), '');
ok('★ 附件不跨会话带（明说的边界，不是漏了）', /setAttachments\(\[\]\); \/\/ 附件跨会话不带/.test(composerSrc), '');

// ================================================================ 收尾
console.log('\n--- ④ 三处一起：没有互相破坏 ---');
const tscOk = (() => {
  // 只做「文件都存在且非空」这种最低成本的自检；真 typecheck 在 build 那一步
  const files = [
    'apps/web/src/lib/draft.ts',
    'apps/web/src/components/ErrorBar.tsx',
    'apps/web/src/components/ErrorBar.module.css',
  ];
  return files.every((f) => {
    const p = path.join(ROOT, f);
    return fs.existsSync(p) && fs.statSync(p).size > 100;
  });
})();
ok('★ 三个新文件都落地了（draft.ts / ErrorBar.tsx / ErrorBar.module.css）', tscOk, '');
ok('★ 旧的 .errorBar 样式已从 App.module.css 移除（不留两套）', !/\.errorBar\s*\{/.test(fs.readFileSync(path.join(ROOT, 'apps/web/src/App.module.css'), 'utf8')), '');

const pass = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).map((r) => r.name);
if (failed.length) {
  console.log('\n未通过：');
  for (const n of failed) console.log(`  - ${n}`);
}
console.log(`\n界面三修：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
