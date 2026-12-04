// scripts/send-utf8.mjs —— 往 PodChat 群发中文长消息，**发出后用 hash 回读验证**
//
// 为什么要有这个：2026-11-24 踩到的真事故 —— 用 PowerShell `Invoke-RestMethod -Body <string>`
// 发中文，PS 5.1 会按 **latin-1** 编码 body：汉字变 `?`（U+003F），U+00FF 以内的字符
// （如 `·` U+00B7）编成单字节后在服务端 UTF-8 解码失败变 `�`（U+FFFD）。
// 最坑的是「半损坏」：ASCII 全活着，消息看起来正常，接收方基于残缺内容作答。
//
// 这个脚本走「读 UTF-8 文件 → node fetch」这条已验证安全的路，并且**回读比 hash**
// （不能比长度：汉字→`?` 是等长替换，降级前后长度一样）。
//
// 用法：
//   node scripts/send-utf8.mjs <chatId> <utf8文件>
//   node scripts/send-utf8.mjs <chatId> <utf8文件> --base=http://127.0.0.1:2333
//
// 退出码：0 成功且内容一致 / 2 回读找不到那条 / 3 内容不一致
//
// Created by Zhili
// Executive Produced by June

import crypto from 'node:crypto';
import fs from 'node:fs';

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
const baseArg = args.find((a) => a.startsWith('--base='));
const BASE = baseArg ? baseArg.slice('--base='.length) : 'http://127.0.0.1:2333';

const [chatId, textFile] = positional;
if (!chatId || !textFile) {
  console.error('用法：node scripts/send-utf8.mjs <chatId> <utf8文件> [--base=http://127.0.0.1:2333]');
  process.exit(1);
}

const raw = fs.readFileSync(textFile, 'utf8');
/**
 * ★ 服务端 `sendUserMessage` 会 `trim()` 前后空白，所以比对基准也要先 trim。
 *   不 trim 的话会误报「差 1 个字符」——末尾那个换行被吃掉了（实测踩到）。
 */
const norm = (s) => s.trim();
const sha = (s) => crypto.createHash('sha256').update(norm(s), 'utf8').digest('hex');

const res = await fetch(`${BASE}/api/chats/${chatId}/messages`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ text: raw }),
});
const body = await res.json();
if (!res.ok) {
  console.error('发送失败', res.status, JSON.stringify(body).slice(0, 300));
  process.exit(1);
}

const sentId = body.userMessage?.id;
console.log(`发送 200  msgId=${sentId}  speakers=${(body.speakers ?? []).length}  reason=${body.reason}`);

/**
 * ★ 回读必须按 msgId 精确取，不能用 `messages.at(-1)`：
 *   刚发完那一瞬间 agent 的 `queued` 占位已经插进来了，at(-1) 会取到占位
 *   （实测误报过一次「长度不一致」，白折腾半小时）。
 */
await new Promise((r) => setTimeout(r, 800));
const back = await (await fetch(`${BASE}/api/chats/${chatId}/messages?limit=200&read=0`)).json();
const stored = (back.messages ?? []).find((m) => m.id === sentId);
if (!stored) {
  console.error('回读失败：列表里找不到刚发的那条（可能被分页截掉，调大 limit 或翻页再试）');
  process.exit(2);
}

const got = String(stored.body?.text ?? '');
const sameLen = norm(got).length === norm(raw).length;
const sameSha = sha(got) === sha(raw);
console.log(`发出 ${norm(raw).length} 字 / 库内 ${norm(got).length} 字  长度一致=${sameLen}  hash一致=${sameSha}`);

if (!sameSha) {
  console.error('★ 内容不一致（编码损坏或服务端改写）');
  const a = [...norm(raw)];
  const b = [...norm(got)];
  let i = 0;
  while (i < Math.min(a.length, b.length) && a[i] === b[i]) i++;
  console.error(`  首个不同位置 index=${i}`);
  console.error(`  原: ${JSON.stringify(norm(raw).slice(Math.max(0, i - 10), i + 20))}`);
  console.error(`  存: ${JSON.stringify(norm(got).slice(Math.max(0, i - 10), i + 20))}`);
  const q = (got.match(/\?/g) ?? []).length;
  const fffd = (got.match(/\uFFFD/g) ?? []).length;
  console.error(`  库内 '?' 共 ${q} 个，U+FFFD 共 ${fffd} 个`);
  console.error('  → 若两个计数都 > 0，就是 PS latin-1 编码那条链（见 docs/handoff/HANDOFF-20261124.md §1.3）');
  process.exit(3);
}
