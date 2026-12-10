// 前端水合与草稿验收（v1.9.0）
//
// 两条都是「刷新才看得出」的前端缺陷，没有 DOM 测试支架（P1-6 / P1-7 复核原文）：
//   ① `chatLayout`：服务端 bootstrap 一直带着布局，前端三个水合点全漏 → 设成平铺，刷新回分组
//   ② 草稿：首挂载 `prevChatRef` 初值等于 activeChatId → 跳过 `loadDraft`，300ms 后把空草稿删掉
//
// 验法 = **草稿行为（真跑 `lib/draft.ts` + localStorage 替身）** + **水合接线（源码断言）**。
//   ★ 源码断言是接线守卫，不是行为覆盖：它只能防「有人把这一行删回去」，防不住「逻辑被改歪」。
//     这一条写进 CHANGELOG 的「没验过什么」，别当行为测试看。
//
// 用法：node scripts/accept-ui-hydrate.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const WEB = path.join(ROOT, 'apps', 'web', 'src');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
};

// localStorage 替身（`lib/draft.ts` 全部 try 住，存不进去只是没草稿，不影响打字）
class FakeStorage {
  constructor() {
    this.m = new Map();
  }
  get length() {
    return this.m.size;
  }
  key(i) {
    return Array.from(this.m.keys())[i] ?? null;
  }
  getItem(k) {
    return this.m.has(k) ? this.m.get(k) : null;
  }
  setItem(k, v) {
    this.m.set(k, String(v));
  }
  removeItem(k) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
}
globalThis.localStorage = new FakeStorage();

console.log('\n=== 前端水合与草稿（v1.9.0）===\n');

// ---------------------------------------------------------------- ① chatLayout 接线
{
  const types = read('lib/types.ts');
  ok('Bootstrap 类型里有 chatLayout', /chatLayout\?:\s*'flat'\s*\|\s*'grouped'/.test(types), '');
  const store = read('lib/store.ts');
  const hydrated = (store.match(/chatLayout:\s*b\.chatLayout\s*\?\?\s*'grouped'/g) ?? []).length;
  ok('★ 三个水合点都写 chatLayout（boot / 重连 / refreshStore）', hydrated === 3, `命中 ${hydrated} 处`);
  ok('初始 state 仍是 grouped（服务端没字段时回落）', /chatLayout:\s*'grouped'/.test(store), '');
}

// ---------------------------------------------------------------- ② 草稿首挂载接线
{
  const composer = read('components/Composer.tsx');
  const line = 'prevChatRef = useRef<string | null>(null)';
  ok(
    '★ 首挂 prevChatRef 初值是 null（不再等于 activeChatId 跳过 loadDraft）',
    composer.includes(line),
    `indexOf=${composer.indexOf(line)}`,
  );
  const idxLoad = composer.indexOf('const d = loadDraft(activeChatId)');
  const idxDebounce = composer.indexOf('setTimeout(() => saveDraft(activeChatId');
  ok('★ loadDraft 在 300ms 防抖保存之前（先读后写，别把草稿删掉）', idxLoad > 0 && idxDebounce > idxLoad, `load=${idxLoad} save=${idxDebounce}`);
}

// ---------------------------------------------------------------- ③ 草稿行为
{
  const d = await import('../apps/web/src/lib/draft.ts');
  d.saveDraft('chat_a', { text: '没打完的一半', replyTo: null });
  const back = d.loadDraft('chat_a');
  ok('草稿存进去能读回来', back?.text === '没打完的一半', JSON.stringify(back ?? {}));
  ok('两个会话的草稿互不串', (d.saveDraft('chat_b', { text: 'B 的草稿', replyTo: null }), d.loadDraft('chat_a')?.text === '没打完的一半' && d.loadDraft('chat_b')?.text === 'B 的草稿'), '');
  d.saveDraft('chat_a', { text: '', replyTo: null });
  ok('空草稿会被清掉（不是留一条空记录）', d.loadDraft('chat_a') === null, JSON.stringify(d.loadDraft('chat_a')));
  ok('清掉 A 不影响 B', d.loadDraft('chat_b')?.text === 'B 的草稿', '');
  d.clearDraft('chat_b');
  ok('clearDraft 之后读不到', d.loadDraft('chat_b') === null, '');
}

// ---------------------------------------------------------------- 汇总
const passed = results.filter(Boolean).length;
console.log(`\n前端水合：${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
