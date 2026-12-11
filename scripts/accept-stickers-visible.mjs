// v1.2 验收 · 表情清单可见性（删 LIST_LIMIT 闸 + list_stickers 工具 + 提示带真数字）
//
// 背景（DESIGN-20261203-v1.2 §3.2 / §2.1）：
//   交接说「只挂 30~40 个」，实测根因**不是** 3400 字节预算、也**不是** WINDOW_SIZE，
//   而是 `stickerCatalogForAgent()` 出口那个 `LIST_LIMIT = 30`（它把 40 的窗口砍回 30）。
//   实测：模型只看到 30 张、字节预算只用 2176/3400、57 张完全看不见。
//
// 本套件钉死四件事：
//   ① LIST_LIMIT 真的删了（清单条目 = 窗口条目，不再被二次截断）
//   ② list_stickers 能查全集、能按 query 过滤、offset 越界不崩
//   ③ 提示里的数字是**运行时算的**（改库就跟着变，不许写死）
//   ④ limits.listLimit 变 null 且前端类型容得下
//
// 用法：npx tsx scripts/accept-stickers-visible.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ 必须在任何服务端模块之前
import { serverRoutes } from './lib/source.mjs'; // ★ v1.9.2：路由拆成目录后读整棵树

import fs from 'node:fs';
import path from 'node:path';
import { insertAgent } from '../apps/server/src/core/repo.ts';
import { stickerCatalogForAgent, listStickers } from '../apps/server/src/core/stickers.ts';
import { STICKER_SECTION_BUDGET_BYTES } from '../apps/server/src/core/context.ts';
import { WINDOW_SIZE } from '../apps/server/src/core/stickerwindow.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'stickers-visible-data');
fs.rmSync(DATA, { recursive: true, force: true });
useDataDir(DATA);
assertIsolated();

const results = [];
function check(name, cond, detail = '') {
  results.push(!!cond);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `  ← ${detail}`}`);
}

// ================================================================ A. LIST_LIMIT 真的删了
console.log('=== A. LIST_LIMIT 闸已删除 ===');
const stickersSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/stickers.ts'), 'utf8');
/** ★ 阴性对照：确认源码里真的没有 `export const LIST_LIMIT` */
check('A1 源码里不再导出 LIST_LIMIT', !/export\s+const\s+LIST_LIMIT/.test(stickersSrc));
check('A2 代码里不再有 slice(0, LIST_LIMIT)（注释不算）', !/\bslice\(0,\s*LIST_LIMIT\)\s*[;.]/.test(stickersSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
check('A3 只留字节预算一个闸（常量还在）', STICKER_SECTION_BUDGET_BYTES === 3400, String(STICKER_SECTION_BUDGET_BYTES));
check('A4 窗口大小仍是 40', WINDOW_SIZE === 40, String(WINDOW_SIZE));

// ================================================================ 准备：建 agent + 表情
const agent = insertAgent({ name: 'StickerProbe', handle: 'sticker-probe', persona: '' });

/**
 * 造 50 张表情。
 * ★ 直接写库而不是走 `createSticker()`：那个函数要求 blob **真实存在于 blobs 目录**
 *   （v0.21.20 的护栏，防任意字符串注入），这里要的是「清单里有 50 条」这个布局条件，
 *   造 50 张真图既慢又和本套件要验的东西无关。
 */
const MADE = 50;
{
  const { getDb } = await import('../apps/server/src/db/index.ts');
  const db = getDb();
  const now = Date.now();
  const ins = db.prepare(
    'INSERT INTO stickers (id, blob, thumb, label, aliases_json, scope, owner_id, uses, last_used_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  );
  for (let i = 0; i < MADE; i += 1) {
    const label = i < 5 ? `猫娘-测试${i}` : `普通-测试${i}`;
    const aliases = i === 0 ? ['暗中观察'] : [];
    ins.run(`stk-${String(i).padStart(3, '0')}`, `blob-${i}`, null, label, JSON.stringify(aliases), 'global', null, 0, null, now + i);
  }
}

console.log('\n=== B. 清单条目 = 窗口条目（不再被二次截断）===');
const catalog = stickerCatalogForAgent(agent.id);
const all = listStickers(agent.id);
check('B1 库里确实有 50 张', all.length === MADE, String(all.length));
/**
 * ★ 没有 chatId → 走 `[...all]` 兜底路径（不读窗口）。
 *   此时返回条数应等于 `all.length`（50），**不是** 30 —— 这就是删掉 LIST_LIMIT 的直接证据。
 */
check('B2 无窗口时返回全量 50 条（不是 30）', catalog.length === MADE, `返回 ${catalog.length}`);
check('B3 阴性对照：不能再是 30', catalog.length !== 30, String(catalog.length));

// ================================================================ C. list_stickers 工具
console.log('\n=== C. list_stickers 工具行为 ===');
const { FILE_TOOLS, isFileTool, runFileTool } = await import('../apps/server/src/core/filetools.ts');

check('C1 工具已注册进 FILE_TOOLS', FILE_TOOLS.some((t) => t.name === 'list_stickers'));
check('C2 isFileTool 认得它', isFileTool('list_stickers') === true);
const def = FILE_TOOLS.find((t) => t.name === 'list_stickers');
check('C3 参数里有 query（评审 3/3 要求）', !!def?.parameters?.properties?.query);
check('C4 描述里说明「清单放不下全部」', /放不下|列不全|全部/.test(def?.description ?? ''), (def?.description ?? '').slice(0, 60));

const ctx = {
  agentId: agent.id,
  chatId: 'chat-probe',
  sessionId: 'session-probe',
  budget: { readBytes: 0, turnReadBytes: 0 },
};

const r1 = await runFileTool('list_stickers', {}, ctx);
check('C5 不带参 → 成功', r1.ok === true, JSON.stringify(r1.result).slice(0, 100));
check('C6 返回 total = 50', r1.result.total === MADE, String(r1.result.total));
check('C7 默认 limit 50 → 一次给满', r1.result.items.length === Math.min(50, MADE), String(r1.result.items.length));

/**
 * ★★ v1.2.1（小嘎 12-03 实测反馈）——**这组是本套件原本漏掉的**。
 *
 *   12-03 第一版 `list_stickers` 读的是 epoch **窗口**（和静态清单同一份 40 张），
 *   于是它只能看到「清单里已经有的」，清单外的照样看不到，等于没开放。
 *   小嘎实测：搜「龙」「龙娘」都 0 命中，然后问「你不用 list_stickers 能看到原来那 30 张吗」。
 *
 *   本套件原来只造了 50 张、断言 total 对得上，**没验「窗口外的能不能看到」**。
 *   现在造一个真实的多寡对比：先建窗口（WINDOW_SIZE=40），再断言工具能看到 41 张之后。
 */
{
  const { ensureWindow, readWindow, WINDOW_SIZE: WS } = await import('../apps/server/src/core/stickerwindow.ts');
  const { listStickers: ls } = await import('../apps/server/src/core/stickers.ts');
  const winChat = 'chat-window-probe';
  const win = ensureWindow(winChat, ls(agent.id));
  const winIds = new Set(win.ids);
  console.log(`  （窗口 ${winIds.size} 条 / 库 ${ls(agent.id).length} 条）`);

  const inWin = await runFileTool('list_stickers', { limit: 100 }, { ...ctx, chatId: winChat });
  check('C15 ★ 工具能看到**窗口外**的那些（total = 全库，不是窗口大小）', inWin.result.total === MADE, `total=${inWin.result.total}，窗口=${winIds.size}`);
  check('C16 ★ 工具返回的条目**多于窗口**（这才是「全集入口」）', inWin.result.items.length > winIds.size, `返回 ${inWin.result.items.length} 条，窗口只有 ${winIds.size} 条`);

  /** 找一个「在库里但不在窗口里」的标签，工具必须搜得到它 */
  const outside = ls(agent.id).filter((s) => !winIds.has(s.id));
  if (outside.length) {
    const target = outside[0];
    const found = await runFileTool('list_stickers', { query: target.label }, { ...ctx, chatId: winChat });
    check(`C17 ★ 窗口外的表情能搜到（${target.label}）`, found.result.matched >= 1, `matched=${found.result.matched}`);
  } else {
    check('C17 ★ 窗口外的表情能搜到', false, '造的库里没有窗口外的表情，夹具不成立');
  }
}

const r2 = await runFileTool('list_stickers', { query: '猫娘' }, ctx);
check('C8 query 过滤：只回 5 条猫娘', r2.result.matched === 5, String(r2.result.matched));
check('C9 query 结果里的标签都含「猫娘」', r2.result.items.every((it) => it.label.includes('猫娘')));

const r3 = await runFileTool('list_stickers', { query: '暗中观察' }, ctx);
check('C10 query 也能匹配**别名**', r3.result.matched >= 1, String(r3.result.matched));

const r4 = await runFileTool('list_stickers', { offset: 9999 }, ctx);
check('C11 offset 越界 → 不崩、回空列表', r4.ok === true && r4.result.items.length === 0, JSON.stringify(r4.result.items));

const r5 = await runFileTool('list_stickers', { limit: 5 }, ctx);
check('C12 limit 生效', r5.result.items.length === 5, String(r5.result.items.length));
check('C13 limit 截断时回执写「还有 N 张」', /还有 \d+ 张/.test(r5.result.note ?? ''), r5.result.note);

const r6 = await runFileTool('list_stickers', { limit: 9999 }, ctx);
check('C14 limit 上限被夹到 100', r6.result.limit <= 100, String(r6.result.limit));

// ================================================================ C'（v1.3.0）：渲染给模型的文本
/**
 * ★★★ v1.3.0（小嘎 12-03 实测 + 12-04 评审）：**上面 C5~C17 全绿，模型却一条都收不到。**
 *
 *   根因：本套件只查结构化的 `result`，而模型看到的是 `renderFileOutcomeForModel()` 的返回值。
 *   那个函数缺 `list_stickers` 分支，掉进兜底 `return o.brief`（只有一行统计）。
 *
 *   `result.items.length === 50` 绿得发亮，`modelText` 却只有「表情全集共 87 张，下面是第 1~5 张」。
 *   —— 断言停在的层次和事故发生的层次差了一层。
 *
 *   所以这组**直接调渲染函数**，查模型真正收到的那段文本。
 */
console.log("\n=== C'. 渲染给模型的文本（v1.3.0 新增：这层才是模型看到的）===");
{
  const { renderFileOutcomeForModel } = await import('../apps/server/src/core/filetools.ts');
  const identity = (t) => t; // turn.ts 对非 read_file/read_attachment 传的就是恒等函数

  // 阴性对照基线：先确认「什么都不改时，items 里有几条」
  const r5raw = await runFileTool('list_stickers', { limit: 5 }, ctx);
  check("C18-a 夹具成立：结构化 items 有 5 条", r5raw.result.items.length === 5, String(r5raw.result.items.length));

  const txt5 = renderFileOutcomeForModel(r5raw, identity);
  const bullets = (txt5.match(/^- /gm) ?? []).length;
  check(
    'C18 ★ 渲染文本里真的有 5 条标签（模型能看见名字）',
    bullets === 5,
    `条目 ${bullets} 条；渲染文本前 120 字：${JSON.stringify(txt5.slice(0, 120))}`,
  );

  check(
    'C19 ★ 渲染文本带翻页提示（模型才知道还有更多）',
    /还有 \d+ 张/.test(txt5),
    JSON.stringify(txt5.slice(-100)),
  );

  /** 阴性对照：items 清空后条目数必须为 0，但统计行仍在 —— 证明 C18 不是正则凑巧 */
  const emptyOutcome = { ...r5raw, result: { ...r5raw.result, items: [] } };
  const txtEmpty = renderFileOutcomeForModel(emptyOutcome, identity);
  const emptyBullets = (txtEmpty.match(/^- /gm) ?? []).length;
  check(
    'C20 阴性对照：items 为空时条目数为 0 而统计行仍在',
    emptyBullets === 0 && /表情全集共 \d+ 张/.test(txtEmpty),
    `条目 ${emptyBullets} 条；文本：${JSON.stringify(txtEmpty.slice(0, 80))}`,
  );

  /** 格式对齐静态清单：`- 标签（也可以叫：别名）` */
  check(
    'C21 ★ 条目格式与静态清单一致（带别名时写「也可以叫：」）',
    /- \d+\. \[.+\]（也可以叫：/.test(txt5) || /- \d+\. \[.+\]$/m.test(txt5),
    JSON.stringify(txt5.slice(0, 200)),
  );
}

// ================================================================ D. 提示里的数字是运行时算的
console.log('\n=== D. 提示数字运行时算（不许写死）===');
const ctxSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/context.ts'), 'utf8');
check('D1 提示里有 totalAll 插值', /\$\{totalAll\}/.test(ctxSrc));
check('D2 提示里点名 list_stickers', /list_stickers/.test(ctxSrc));
/** ★ 阴性对照：不许出现写死的「87 张」「30 张」这类字面量 */
check('D3 提示里没有写死的「87 张」', !/一共 87 张/.test(ctxSrc));
check('D4 提示里没有写死「只列了 30 张」', !/列了 30 张/.test(ctxSrc));

/**
 * ★★ v1.2.1（六月 12-03 定）：**系统提示固定列 30 张，`list_stickers` 查全部**。
 *   两层职责必须分开 —— 12-03 第一版两边都是 40 张，小嘎实测「工具和清单完全一致，等于没开放」。
 */
check('D5 静态段有 STATIC_LIST_LIMIT = 30', /STATIC_LIST_LIMIT\s*=\s*30/.test(ctxSrc), '没找到 30 的常量');
check('D6 静态段用的是 slice 后的 staticCatalog', /staticCatalog\s*=\s*catalog\.slice\(0,\s*STATIC_LIST_LIMIT\)/.test(ctxSrc));
check('D7 提示里说清「上面只是最常用的 N 张」', /上面只是\*\*最常用的 \$\{staticCatalog\.length\} 张\*\*/.test(ctxSrc), '提示没交代清单只是子集');
check('D8 提示里说清「其余用 list_stickers 能查到」', /其余用 list_stickers 能查到/.test(ctxSrc));
check('D9 提示里警告「清单外的名字要先确认再写」', /名字必须先用 list_stickers 确认/.test(ctxSrc));

// ================================================================ E. limits.listLimit → null
console.log('\n=== E. limits.listLimit 变 null ===');
const routesSrc = serverRoutes();
check('E1 routes 里 listLimit 已是 null', /listLimit:\s*null/.test(routesSrc));
check('E2 routes 不再 import LIST_LIMIT', !/\bLIST_LIMIT\b/.test(routesSrc));
const webApiSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/api.ts'), 'utf8');
check('E3 前端类型允许 null', /listLimit:\s*number\s*\|\s*null/.test(webApiSrc), '前端类型未放宽');

// ================================================================ 收尾
const pass = results.filter(Boolean).length;
console.log(`\n表情清单可见性：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
