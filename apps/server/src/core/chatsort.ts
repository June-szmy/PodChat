// 会话列表手动排序（v0.21.11）
//
// 起因（六月 2026-11-26）：左栏会话列表要能拖动改顺序。
//
// ★★ 为什么存 `settings` 而不是 `chats.sort_order`（四个模型 3:1 判这个方向）：
//   - 顺序是**视图偏好**，不是 chat 的实体属性；它不参与任何业务计算；
//   - 零 DDL、零迁移、零降级风险 —— 坏 JSON 一律回落 `updated_at`，
//     和 `extrapaths.ts` 读配置是同一个兜底姿势；
//   - 真要挪走（以后做多用户同步）成本一样，现在不必为一个显示顺序动库。
//
// ★★ 读路径和写路径**必须是同一条落位规则**（千问抓的那处自相矛盾）：
//   库里存在、但没出现在顺序表里的会话（= 顺序表存下来之后才新建的）一律**插顶部**，
//   它们之间按 `updated_at DESC`。这和微信「新会话在上面」一致，
//   也不会出现「拖完某一段自己从第 3 位跳到第 1 位」。
//
// ★ 冻结语义（六月这轮的口径，四个模型 3:1 支持）：
//   没排过 → 完全按 `updated_at DESC`（现状不变，新消息会把会话顶上去）；
//   排过一次 → **冻结**：现有会话位置不动，新消息不再把它顶上去。
//   出口是 `DELETE /api/chats/order`（「恢复自动排序」），否则用户被自己的排序困住。
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';

/** `settings` 里的键。值是一段 JSON：`{"rev":3,"order":["id1","id2"]}` */
export const CHAT_ORDER_KEY = 'ui.chat_order';

export interface ChatOrder {
  /** 每次成功写入 +1。客户端带 `expectedRev` 就能拿到 409（两个标签页同拖时后写覆盖先写） */
  rev: number;
  order: string[];
}

/**
 * 读顺序表。坏数据一律当「没排过」——**绝不因为一段 JSON 把左栏弄挂**。
 * 只保留非空字符串、去重，最多 500 条（一个人不可能有更多会话；超了说明数据坏了）。
 */
export function readChatOrder(): ChatOrder | null {
  const row = getSetting(CHAT_ORDER_KEY);
  if (!row?.plain) return null;
  try {
    const parsed = JSON.parse(row.plain) as { rev?: unknown; order?: unknown };
    const arr = Array.isArray(parsed?.order) ? parsed.order : [];
    const seen = new Set<string>();
    const order: string[] = [];
    for (const item of arr) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      if (order.length >= 500) break;
    }
    if (order.length === 0) return null;
    const rev = Number.isFinite(Number(parsed?.rev)) ? Math.max(0, Math.floor(Number(parsed.rev))) : 0;
    return { rev, order };
  } catch {
    return null;
  }
}

/** 写顺序表：rev 自增，整表覆盖（不接受增量，增量会让两份顺序表打架） */
export function writeChatOrder(ids: string[]): ChatOrder {
  const cur = readChatOrder();
  const next: ChatOrder = { rev: (cur?.rev ?? 0) + 1, order: ids };
  setSetting(CHAT_ORDER_KEY, { plain: JSON.stringify(next) });
  return next;
}

/** 恢复自动排序：删掉这段 JSON，回落到 `updated_at DESC` */
export function resetChatOrder(): void {
  setSetting(CHAT_ORDER_KEY, { plain: null });
}

/**
 * 按顺序表重排。
 *
 * @param chats 已经按 `updated_at DESC` 排好的列表（`listChats()` 的输出）
 * @param o     顺序表；`null` = 没排过 → 原样返回（保持现状）
 */
export function mergeChatOrder<T extends { id: string }>(chats: T[], o: ChatOrder | null): T[] {
  if (!o || o.order.length === 0) return chats;
  const byId = new Map(chats.map((c) => [c.id, c]));
  const placed = new Set<string>();
  const ordered: T[] = [];
  for (const id of o.order) {
    const c = byId.get(id);
    if (!c || placed.has(id)) continue; // 已删除 / 已归档的脏 id：静默剔除（读时不写回，别在 GET 里改库）
    placed.add(id);
    ordered.push(c);
  }
  // 没出现在顺序表里的（新建的）插顶部，彼此仍按 updated_at DESC
  const rest = chats.filter((c) => !placed.has(c.id));
  return [...rest, ...ordered];
}

/**
 * 校验客户端传来的 `ids`。
 *
 * ★★ 只拦两类**真错误**（重复、不是字符串数组），其余一律宽容合并 ——
 *   这是四个模型共同点出来的一处坑：若要求「id 集合与当前未归档会话全等」，
 *   另一个标签页刚建/刚归档一个会话，本标签页一拖就 **400**，而用户只知道
 *   「我拖了一下第 3 行，报错了」。顺序表本来就该是「我排过的那部分」。
 */
export function normalizeOrderInput(raw: unknown): { ok: true; ids: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'ids 必须是字符串数组' };
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, error: 'ids 里有非字符串项' };
    const id = item.trim();
    if (!id) return { ok: false, error: 'ids 里有空字符串' };
    if (seen.has(id)) return { ok: false, error: `ids 里有重复项：${id}` };
    seen.add(id);
    ids.push(id);
  }
  if (ids.length === 0) return { ok: false, error: 'ids 不能是空数组（恢复自动排序请用 DELETE）' };
  return { ok: true, ids };
}
