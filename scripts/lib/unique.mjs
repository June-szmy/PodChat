// 验收脚本共用小工具
//
// Created by Zhili
// Executive Produced by June

/**
 * 造一个**真的**唯一 handle。
 *
 * ★ 2026-11-20 踩到的坑（不是产品 bug，是测试基建 bug）：
 *   验收脚本里清一色写 `handle: \`mm${i + 1}${Date.now() % 1000}\`` ——
 *   前缀 + 0~999 的尾数。而 handle 在库里是 `UNIQUE` 的，
 *   且 accept-p1 / accept-p1b / accept-p2a / accept-passphrase 这几套
 *   **直接打 live 的 2333 库、跑完还不清理**。
 *   于是每跑一轮就往库里堆 3~6 个测试 agent，尾数空间只有 1000 个槽。
 *   跑够几百轮必然撞车 → 「建 3 个 agent」偶发红，而且同一套代码单独跑永远是绿的
 *   （因为单独跑时恰好不撞）。
 *
 *   这类「偶发红」最坑的地方在于：它看起来像产品 bug，实际是测试自己污染了自己。
 *   修法两条一起上：
 *     ① handle 用**真随机**（时间戳 + 随机数 + 计数器），撞车概率降到可忽略；
 *     ② 打 live 库的那几套在收尾时把造的东西删掉（见 cleanupAgent / cleanupChat）。
 *
 * @param prefix 人类可读前缀（方便在库里一眼看出是哪套脚本造的）
 */
let seq = 0;

export function uniqueHandle(prefix) {
  seq += 1;
  const t = Date.now().toString(36);
  const r = Math.floor(Math.random() * 1e6).toString(36);
  return `${prefix}_${t}${r}${seq}`;
}

/**
 * 收尾清理：删掉本套脚本造的 agent。
 *
 * ★ 只用于**打 live 库**的那几套（accept-p1 / p1b / p2a / passphrase）。
 *   打独立端口（DATA_DIR 指到 tmp/）的套件不需要它 —— 那些库脚本结束就整个删了。
 */
export async function cleanupAgent(api, id) {
  if (!id) return;
  await api(`/api/agents/${id}`, { method: 'DELETE' }).catch(() => undefined);
}

/** 收尾清理：删掉本套脚本造的 chat（连带消息/成员） */
export async function cleanupChat(api, id) {
  if (!id) return;
  await api(`/api/chats/${id}`, { method: 'DELETE' }).catch(() => undefined);
}
