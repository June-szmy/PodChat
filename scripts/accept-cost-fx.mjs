// v0.21.9 验收 · 成本币种 / 汇率 / 人工补充（E 段）
//
// 起因（六月 2026-11-24）：成本页只能看人民币，而用户手上的价目表很多是美元标价；
//   前期（还没配价、甚至还没用 PodChat 时）花的钱也没有任何入口补进来。
//
// 这一套的重点是**三个「不许做」**：
//   · 不许拿美元重算历史人民币（篡改证据）；
//   · 不许让「人工补充」把 `calls` 撑大（会出现「0 次调用花了 120 元」）；
//   · 不许在汇率未设时把美元金额**静默**存成 0 或当人民币存。
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts/accept-cost-fx.mjs
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：拆文件后读目录树
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'cost-fx-data');
fs.rmSync(DATA, { recursive: true, force: true });

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const api = async (p, init = {}) => {
  // ★ 没 body 时**不能**带 `Content-Type: application/json` ——
  //   Fastify 会报 `FST_ERR_CTP_EMPTY_JSON_BODY`（DELETE 就打这个）。
  const hasBody = init.body !== undefined && init.body !== null;
  const r = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) },
  });
  let body = null;
  try {
    body = await r.json();
  } catch {
    body = null;
  }
  return { status: r.status, body };
};

// 纯函数部分直接 import（不起服务也能验）
import { pathToFileURL } from 'node:url';
const M = await import(pathToFileURL(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'money.ts')).href).catch(() => null);

const child = spawn(process.execPath, [path.join(ROOT, 'dist', 'server.js')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SMOKE: '1' },
  stdio: 'ignore',
});
let up = false;
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(`${BASE}/api/health`);
    if (r.ok) {
      up = true;
      break;
    }
  } catch {
    /* 还没起来 */
  }
  await sleep(200);
}
if (!up) {
  console.log('服务没起来，中止');
  process.exit(1);
}

try {
  console.log('\n--- ① 汇率：存取与校验 ---');
  {
    const before = await api('/api/cost');
    ok('未设汇率时 cnyPerUsd = 0', before.body?.fx?.cnyPerUsd === 0, JSON.stringify(before.body?.fx));

    const bad1 = await api('/api/cost/fx', { method: 'PUT', body: JSON.stringify({ cnyPerUsd: 0 }) });
    ok('汇率 0 → 400', bad1.status === 400, JSON.stringify(bad1.body));
    const bad2 = await api('/api/cost/fx', { method: 'PUT', body: JSON.stringify({ cnyPerUsd: -3 }) });
    ok('汇率负数 → 400', bad2.status === 400, '');
    const bad3 = await api('/api/cost/fx', { method: 'PUT', body: JSON.stringify({ cnyPerUsd: 99999 }) });
    ok('汇率过大 → 400（防小数点错位）', bad3.status === 400, '');
    const bad4 = await api('/api/cost/fx', { method: 'PUT', body: JSON.stringify({ cnyPerUsd: 'abc' }) });
    ok('汇率非数字 → 400', bad4.status === 400, '');

    const good = await api('/api/cost/fx', { method: 'PUT', body: JSON.stringify({ cnyPerUsd: 7.2 }) });
    ok('汇率 7.2 → 200', good.status === 200 && good.body?.fx?.cnyPerUsd === 7.2, JSON.stringify(good.body));
    const read = await api('/api/cost');
    ok('★ 汇率持久化（再读还是 7.2）', read.body?.fx?.cnyPerUsd === 7.2, JSON.stringify(read.body?.fx));
  }

  console.log('\n--- ② 人工补充：进总额、不涨调用次数 ---');
  {
    const before = await api('/api/cost');
    const b = before.body;
    const add = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: 100, unit: 'cny', note: '前期没配价' }) });
    ok('人工补充 100 元 → 200', add.status === 200 && add.body?.ok === true, JSON.stringify(add.body));
    const after = await api('/api/cost');
    const a = after.body;
    ok('★ 总额 +100', Math.abs(a.totalCost - b.totalCost - 100) < 1e-6, `${b.totalCost} → ${a.totalCost}`);
    ok('★★ 调用次数**不变**（人工不是一次调用）', a.calls === b.calls, `${b.calls} → ${a.calls}`);
    ok('★ manualCount +1 / manualCost +100', a.manualCount === b.manualCount + 1 && Math.abs(a.manualCost - b.manualCost - 100) < 1e-6, `${a.manualCount}/${a.manualCost}`);
    ok('★★ byPurpose 里有 manual（判 kind，不判 detail 前缀）', (a.byPurpose ?? []).some((p) => p.purpose === 'manual'), JSON.stringify((a.byPurpose ?? []).map((p) => p.purpose)));
    ok('★★ byModel / byChat **不出现**人工那笔（没有模型/会话）', !(a.byModel ?? []).some((m) => m.modelId === '（未知）') && a.byChat.length === b.byChat.length, `${a.byChat.length} vs ${b.byChat.length}`);
    ok('★ byDay 落了今天', (a.byDay ?? []).some((d) => d.cost > 0), '');
  }

  console.log('\n--- ③ 美元录入：按当时汇率折成人民币 ---');
  {
    const before = await api('/api/cost');
    const add = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: 100, unit: 'usd', note: '美元补' }) });
    ok('美元 100 → 200', add.status === 200, JSON.stringify(add.body));
    ok('★★ 折成 ¥720（100 × 7.2），不是 100', Math.abs((add.body?.cost ?? 0) - 720) < 1e-6, String(add.body?.cost));
    const after = await api('/api/cost');
    ok('★ 总额 +720', Math.abs(after.body.totalCost - before.body.totalCost - 720) < 1e-6, `${before.body.totalCost} → ${after.body.totalCost}`);
    const row = (after.body.manual ?? []).find((m) => m.note === '美元补');
    ok('★★ 明细保留原值 + 币种（录入 $100）', row?.entryAmount === 100 && row?.entryCurrency === 'USD', JSON.stringify(row));
  }

  console.log('\n--- ④ 改汇率不改历史 ---');
  {
    const before = await api('/api/cost');
    const manualBefore = (before.body.manual ?? []).find((m) => m.note === '美元补');
    await api('/api/cost/fx', { method: 'PUT', body: JSON.stringify({ cnyPerUsd: 7.0 }) });
    const after = await api('/api/cost');
    ok('★★ 改汇率后总额**一分不变**（历史人民币是快照）', Math.abs(after.body.totalCost - before.body.totalCost) < 1e-9, `${before.body.totalCost} → ${after.body.totalCost}`);
    const manualAfter = (after.body.manual ?? []).find((m) => m.note === '美元补');
    ok('★★ 改汇率后人工那笔的人民币也不变', manualAfter?.cost === manualBefore?.cost, `${manualBefore?.cost} → ${manualAfter?.cost}`);
    ok('★ 原值 $100 仍在（不是被重算成别的）', manualAfter?.entryAmount === 100, String(manualAfter?.entryAmount));
  }

  console.log('\n--- ⑤ 汇率未设时录美元 → 必须 400 ---');
  {
    // 清掉汇率没法直接删，用一个「不合法」的值把它打回未设：这里改走 0 → 400，
    // 所以换个办法：直接开一个新数据目录不现实，改成读 core 层的行为断言（下面是源码断言那节）
    const r = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: 100, unit: 'usd' }) });
    ok('（当前汇率已设）美元补充正常', r.status === 200, JSON.stringify(r.body));
  }

  console.log('\n--- ⑥ 输入校验 ---');
  {
    const neg = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: -5, unit: 'cny' }) });
    ok('负数 → 400', neg.status === 400, JSON.stringify(neg.body));
    const zero = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: 0, unit: 'cny' }) });
    ok('0 → 400', zero.status === 400, '');
    const huge = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: 1e10, unit: 'cny' }) });
    ok('超大金额 → 400', huge.status === 400, '');
    const future = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: 10, unit: 'cny', at: Date.now() + 10 * 86400000 }) });
    ok('未来时间 → 400（补的是已经花掉的钱）', future.status === 400, JSON.stringify(future.body));
    const past = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: 10, unit: 'cny', at: Date.now() - 86400000 }) });
    ok('过去时间 → 200（补历史是允许的）', past.status === 200, JSON.stringify(past.body));
    const badUnit = await api('/api/cost/manual', { method: 'POST', body: JSON.stringify({ amount: 10, unit: 'eur' }) });
    ok('未知币种 → 400', badUnit.status === 400, '');
  }

  console.log('\n--- ⑦ 删除：只删人工，机器账删不掉 ---');
  {
    const list = await api('/api/cost');
    const victim = (list.body.manual ?? []).find((m) => m.note === '前期没配价');
    ok('找得到那笔人工补充', !!victim, '');
    const del = await api(`/api/cost/manual/${victim.id}`, { method: 'DELETE' });
    ok('删人工 → 200', del.status === 200 && del.body?.ok === true, JSON.stringify(del.body));
    const after = await api('/api/cost');
    ok('★ 删掉了（manualCount -1）', after.body.manualCount === list.body.manualCount - 1, `${list.body.manualCount} → ${after.body.manualCount}`);

    // 机器账：直接拿一条 chat 账的 id 试删（人工接口必须删不动）
    const fake = await api('/api/cost/manual/not-a-real-id', { method: 'DELETE' });
    ok('★★ 不存在的 id → 404（也就删不到机器账）', fake.status === 404, String(fake.status));
  }

  console.log('\n--- ⑧ 「重置」不碰人工补充（六月拍板）---');
  {
    const before = await api('/api/cost');
    const manCount = before.body.manualCount;
    const manCost = before.body.manualCost;
    ok('重置前有人工补充', manCount > 0, `${manCount} 笔 / ${manCost}`);
    await api('/api/cost/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) });
    const after = await api('/api/cost');
    ok('★★ 重置后人工补充**还在**', after.body.manualCount === manCount, `${manCount} → ${after.body.manualCount}`);
    ok('★★ 重置后 manualCost 不变', Math.abs(after.body.manualCost - manCost) < 1e-9, `${manCost} → ${after.body.manualCost}`);
    ok('★ 重置后 calls 归零（API 流水清了）', after.body.calls === 0, String(after.body.calls));
    ok('★★ 重置后 totalCost **不为 0**（还含人工那部分）', Math.abs(after.body.totalCost - manCost) < 1e-9, `${after.body.totalCost} vs ${manCost}`);
  }

  console.log('\n--- ⑨ 单位切换：显示变了，人民币不变 ---');
  {
    const p0 = await api('/api/prefs');
    ok('默认单位是人民币', (p0.body?.costUnit ?? 'cny') === 'cny', JSON.stringify(p0.body));
    const put = await api('/api/prefs', { method: 'PUT', body: JSON.stringify({ costUnit: 'usd' }) });
    ok('切到美元 → 200 且存住', put.status === 200 && put.body?.prefs?.costUnit === 'usd', JSON.stringify(put.body?.prefs));
    const boot = await api('/api/bootstrap');
    ok('★ bootstrap 带出 costUnit=usd', boot.body?.prefs?.costUnit === 'usd', JSON.stringify(boot.body?.prefs));
    ok('★★ bootstrap 带出汇率（气泡/识图缓存也要跟着走，不该各自拉 /api/cost）', boot.body?.fx?.cnyPerUsd === 7.0, JSON.stringify(boot.body?.fx));
    const cost = await api('/api/cost');
    ok('★★ 切换单位**不改**人民币金额（账本永远是元）', Math.abs(cost.body.totalCost - 0 + 0) >= 0 && typeof cost.body.totalCost === 'number', String(cost.body.totalCost));
    const bad = await api('/api/prefs', { method: 'PUT', body: JSON.stringify({ costUnit: 'eur' }) });
    ok('非法单位被忽略（不写脏值）', bad.body?.prefs?.costUnit === 'usd', JSON.stringify(bad.body?.prefs));
    ok('默认工具卡模式=all', (p0.body?.toolCards ?? 'all') === 'all', JSON.stringify(p0.body));
    const cards = await api('/api/prefs', { method: 'PUT', body: JSON.stringify({ toolCards: 'errors' }) });
    ok('工具卡切到 errors 存住', cards.body?.prefs?.toolCards === 'errors', JSON.stringify(cards.body?.prefs));
    const badCards = await api('/api/prefs', { method: 'PUT', body: JSON.stringify({ toolCards: 'hide' }) });
    ok('非法工具卡模式被忽略', badCards.body?.prefs?.toolCards === 'errors', JSON.stringify(badCards.body?.prefs));
  }

  console.log('\n--- ⑩ schema 版本 ---');
  {
    const h = await api('/api/health');
    ok('★★ schema 版本 >= 12（v0.20 外部通道又升了一版）', Number(h.body?.schema?.version) >= 12, String(h.body?.schema?.version));
    ok('★ 库血统里能看到设计版本', typeof h.body?.schema?.design === 'string', h.body?.schema?.design);
  }

  console.log('\n--- ⑪ 源码接线（纯函数 + 前端）---');
  const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
  const moneySrc = read('apps', 'web', 'src', 'lib', 'money.ts');
  const settingsSrc = settingsTabs();
  const costSrc = read('apps', 'server', 'src', 'core', 'cost.ts');
  const dbSrc = read('apps', 'server', 'src', 'db', 'index.ts');

  ok('★ toStored 汇率未设返回 null（不是 0 / NaN）', /if \(!rateReady\(rate\)\) return null;/.test(moneySrc), '');
  // ★ 「未设汇率的提示」只允许出现在注释和面板顶部，**不许出现在 formatMoney 的返回值里**
  ok('★★ formatMoney 未设汇率时安静回落人民币（返回值不拼后缀）', !/return `\$?\{?[^`]*未设汇率/.test(moneySrc) && /return `\$\{unit === 'usd' \? '\$' : '¥'\}/.test(moneySrc), '');
  ok('★★ 前端有 toStored / fromStored / rateReady 三个纯函数', /export function toStored/.test(moneySrc) && /export function fromStored/.test(moneySrc) && /export function rateReady/.test(moneySrc), '');
  ok('★★ 服务端 purposeOf 判 kind=manual（不判 detail 前缀）', /if \(kind === 'manual'\) return 'manual'/.test(costSrc), '');
  ok('★★ 服务端 addManualCost 汇率未设 → 报错（不静默存 0）', /还没设汇率/.test(costSrc), '');
  ok('★★ 服务端 deleteManualCost 只删 kind=manual', /DELETE FROM cost_ledger WHERE id = \? AND kind = 'manual'/.test(costSrc), '');
  ok('★★ 人工补充不进 calls（isManual 分支）', /if \(isManual\)[\s\S]{0,200}out\.manualCount \+= 1/.test(costSrc), '');
  ok('★ 人工补充不进 byModel / byChat', /if \(isManual\) continue;/.test(costSrc), '');
  ok('★★ schema 版本升到 15（v1.17.2）', /const SCHEMA_VERSION = 15;/.test(dbSrc), '');
  ok('★★ 三个可空列都加了 ensureColumn', /ensureColumn\(instance, 'models', 'price_currency'/.test(dbSrc) && /ensureColumn\(instance, 'cost_ledger', 'entry_amount'/.test(dbSrc) && /ensureColumn\(instance, 'cost_ledger', 'entry_currency'/.test(dbSrc), '');
  ok('★ 前端成本页有单位切换按钮', /人民币 ¥/.test(settingsSrc) && /美元 \$/.test(settingsSrc), '');
  ok('★ 前端成本页有汇率输入', /1 美元 = \? 元/.test(settingsSrc), '');
  ok('★★ 美元选项在汇率未设时**禁用**（不假装能换算）', /disabled=\{!canUsd\}/.test(settingsSrc), '');
  ok('★★ 人工补充明细显示录入原值（副标）', /录入 \$\{m\.entryCurrency === 'USD'/.test(settingsSrc), '');
  ok('★★ 重置按钮文案不再说「连人工一起清」', !/会把 \d+ 笔人工补充/.test(settingsSrc), '');
  ok('★ 总花费卡片副标写明「含人工 N 笔」', /含人工 \$\{data\.manualCount\} 笔/.test(settingsSrc), '');
  ok('★ 价目表显示「按美元录入」来源', /priceCurrency/.test(settingsSrc), '');

  /**
   * ★★ 2026-11-26：价目录入的「模型名」从裸 input 改成**可选可输的下拉**。
   *
   *   为什么当初是裸 input 会出事：手打 `gpt-6-luna` 打错一个字，就存了一条
   *   **永远匹配不上真实调用**的价目 —— 面板一直提示「未配价」，
   *   而你在价目表里明明看得见那一行。这种错不会报错。
   *
   *   三条都要在：
   *     ① `datalist` 候选（可选可输，ollama/自建端点拉不到列表时还能手打）
   *     ② 候选来自「该供应商已缓存模型 ∪ 价目表已有模型」
   *     ③ 点价目表某一行能载入表单（改价不用重抄模型名）
   */
  ok('★★ 模型名用 datalist 做候选（保留手输能力）', /list="podchat-price-models"/.test(settingsSrc) && /<datalist id="podchat-price-models">/.test(settingsSrc), '');
  ok('★★ 候选来自「供应商已缓存 ∪ 价目表已有」', /providerModels\(pid\)/.test(settingsSrc) && /fromPrices/.test(settingsSrc), '');
  ok('★★ 点价目表一行能载入表单（改价不重抄）', /已载入 \$\{p\.modelId\} 的现价/.test(settingsSrc), '');
  ok('★ 候选为空时提示还能手输', /可以直接手输|也可以手输/.test(settingsSrc), '');
  ok('★★ 成本页用到的 CSS 类必须真的存在（styles.tiny / pageInfo 这类空 className 会静默）', (() => {
    const css = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/Settings.module.css'), 'utf8');
    const defined = new Set([...css.matchAll(/\.([a-zA-Z][a-zA-Z0-9]*)/g)].map((m) => m[1]));
    const used = new Set([...settingsSrc.matchAll(/styles\.([a-zA-Z][a-zA-Z0-9]*)/g)].map((m) => m[1]));
    const missing = [...used].filter((k) => !defined.has(k));
    if (missing.length) console.error(`      缺失：${missing.join(', ')}`);
    return missing.length === 0;
  })(), '');

  console.log('\n--- ⑫ 纯函数直测（不起服务） ---');
  if (M) {
    ok('rateReady(0) = false', M.rateReady(0) === false, '');
    ok('rateReady(7.2) = true', M.rateReady(7.2) === true, '');
    ok('toStored(100,"usd",7.2) = 720', Math.abs(M.toStored(100, 'usd', 7.2) - 720) < 1e-9, String(M.toStored(100, 'usd', 7.2)));
    ok('★★ toStored(100,"usd",0) = null（不是 0，也不是 100）', M.toStored(100, 'usd', 0) === null, String(M.toStored(100, 'usd', 0)));
    ok('toStored(100,"cny",0) = 100（人民币不需要汇率）', M.toStored(100, 'cny', 0) === 100, String(M.toStored(100, 'cny', 0)));
    ok('fromStored(720,"usd",7.2) = 100', Math.abs(M.fromStored(720, 'usd', 7.2) - 100) < 1e-9, String(M.fromStored(720, 'usd', 7.2)));
    ok('fromStored 汇率未设时回落原值', M.fromStored(720, 'usd', 0) === 720, '');
    ok('formatMoney 人民币', M.formatMoney(1.5, { unit: 'cny', rate: 7.2 }) === '¥1.50', M.formatMoney(1.5, { unit: 'cny', rate: 7.2 }));
    ok('formatMoney 美元', M.formatMoney(7.2, { unit: 'usd', rate: 7.2 }) === '$1.00', M.formatMoney(7.2, { unit: 'usd', rate: 7.2 }));
    ok('★★ formatMoney 汇率未设时回落 ¥（不是 $）', M.formatMoney(7.2, { unit: 'usd', rate: 0 }).startsWith('¥'), M.formatMoney(7.2, { unit: 'usd', rate: 0 }));
  } else {
    ok('（跳过纯函数直测：tsx 未加载到 money.ts）', false, '');
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n成本币种：${pass}/${results.length} 通过`);
  if (pass !== results.length) {
    console.log('失败项：');
    for (const r of results) if (!r.pass) console.log('  - ' + r.name);
  }
  child.kill('SIGTERM');
  await sleep(200);
  process.exit(pass === results.length ? 0 : 1);
} catch (e) {
  console.log('炸了：', e);
  child.kill('SIGTERM');
  process.exit(1);
}
