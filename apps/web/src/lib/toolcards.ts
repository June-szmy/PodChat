// 工具调用的展示归组（v0.11）：把 tool_result 消息挂到「它属于哪一条 agent 回复」上
//
// ★ 为什么要这个文件：
//   `tool_result` 现在是一条**独立消息**（kind='tool_result'，自己的 seq），
//   而 `MessageBubble` 只认 system_note / pass 两种特殊 kind —— 其余一律当普通气泡画。
//   于是 agent 调了一次 `memory_search`，时间线上就多出一条**看起来像它说的话**的气泡：
//       memory_search → 1 条
//         1. 千问提议、我照办的一条……
//   用户分不清「这是它说的」还是「它查到的」。
//
//   要变成 DSH 那样「已调用工具 ⌄」的折叠项，得先知道「这条工具结果归属哪一轮」。
//   归属规则写在这里（纯函数），验收脚本能直接 import 跑断言，不用开浏览器。
//
// Created by Zhili
// Executive Produced by June
import type { Message } from './types.ts';

/** 一条工具结果 + 它是第几次工具循环（1 起） */
export interface ToolCallItem {
  /** 消息 id（展开后可以按它定位） */
  id: string;
  seq: number;
  /** 工具名：memory_search / web_search / send_sticker… */
  name: string;
  ok: boolean;
  /** 人话摘要（后端 `renderToolBrief` 已经写进 body.text） */
  brief: string;
  /** 结构化载荷（展开后要能看原始返回） */
  result: unknown;
  /**
   * ★★ v1.3.0：`result` 是否是**压缩过的**（`body.toolResultFull === false`）。
   *
   *   列表 DTO 从 v1.3.0 起把 `toolResult` 压成 `[{name, ok}]`，展开时要按需拉全文。
   *   ★ 一定要把这个标记带到卡片上：只靠「result 看着不全」去猜，
   *     会把本来就只返回 `{name,ok}` 的正常结果误判成需要拉取。
   */
  toolResultFull?: boolean;
  /** ★ v1.3.0：拉全文时要带上（服务端 `/api/messages/:id` 强制校验归属） */
  chatId: string;
  createdAt: number;
}

/** 一个 agent 回复 + 它这轮调过的所有工具 */
export interface ToolCallGroup {
  /** 归属的那条 agent 消息 id（找不到归属时为 null，会挂成「游离」的） */
  anchorId: string | null;
  items: ToolCallItem[];
  /** 一句话概括：`调用了 2 次工具 · memory_search、web_search` */
  summary: string;
}

const TOOL_KIND = 'tool_result';

function isToolResult(m: Message): boolean {
  return m.kind === TOOL_KIND;
}

/** 把 tool_result 的 body 拆成可展示的条目 */
export function toToolItem(m: Message): ToolCallItem {
  const payload = (m.body as { toolResult?: { name?: string; ok?: boolean; result?: unknown }[] } | undefined)?.toolResult;
  const first = Array.isArray(payload) && payload.length > 0 ? payload[0] : undefined;
  // ★ toolResult 是数组（一轮可能并行调多个），而一条 tool_result 消息对应**一次**工具循环。
  //   所以名字取第一个，但 ok 要「全 ok 才算 ok」—— 有一个失败就该标红。
  const names = (payload ?? []).map((p) => String(p?.name ?? '')).filter(Boolean);
  const allOk = (payload ?? []).every((p) => p?.ok !== false);
  /**
   * ★★ v1.3.0：`toolResultFull === false` = 这是列表档的压缩结果，展开要按需拉。
   *   服务端在 `compactBody()` 里打的标记（`core/dto.ts`）。
   */
  const fullFlag = (m.body as { toolResultFull?: boolean } | undefined)?.toolResultFull;
  return {
    id: m.id,
    seq: m.seq,
    name: names.length > 1 ? names.join(' + ') : (names[0] ?? '工具'),
    ok: allOk,
    brief: String(m.body.text ?? ''),
    result: payload ?? null,
    toolResultFull: fullFlag === false ? false : undefined,
    chatId: m.chatId,
    createdAt: m.createdAt,
  };
}

/**
 * 把工具结果按「它属于哪条 agent 回复」分组。
 *
 * ★ 归属规则（**这是唯一需要想清楚的地方**）：
 *
 *   `tool_result` 的 `roundToken` 是**空的**（见 turn.ts 那段注释：填了会撞
 *   `UNIQUE(chat_id, round_token, sender_id, attempt_idx)` 幂等键），
 *   所以不能按 roundToken 对。
 *
 *   实际的时序是：agent 消息（streaming→done）落库 → 工具结果落库 → 同一 agent
 *   再出一条最终回复。于是同一条时间线上，一个 `tool_result` 的归属 =
 *   **它前面最近的那条、sender_id 相同的 agent 消息**。
 *
 *   ★ 为什么不用「后面最近的一条」：工具结果先落库、最终回复后落库，
 *     按「后面」对的话，最后那个 `tool_result` 会找不到归属（后面没有消息了）。
 *     按「前面」对，即使这一轮中间断了（用户中断/崩溃），也仍能挂到一个真实存在的气泡上。
 *
 *   ★ 找不到归属（前面没有同 agent 的消息）时不丢：给一个 `anchorId: null` 的游离组，
 *     前端照样能显示 —— **宁可位置怪，也不让一条审计记录凭空消失**。
 */
export function groupToolCalls(messages: Message[]): Map<string, ToolCallGroup> {
  const out = new Map<string, ToolCallGroup>();
  const orphans: ToolCallItem[] = [];

  // 按 seq 升序走一遍，记「同会话段内每个 sender 最近的那条 agent 消息」（跨 session 不串台）
  const lastAgentBySender = new Map<string, string>();
  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  const visibleKeys = new Set(
    sorted.filter((m) => !isToolResult(m)).map((m) => `${m.sessionId ?? ''}\0${m.id}`),
  );

  for (const m of sorted) {
    if (isToolResult(m)) {
      const sender = m.senderId ?? '';
      const key = `${m.sessionId ?? ''}\0${sender}`;
      const anchor = lastAgentBySender.get(key) ?? null;
      if (!anchor) {
        orphans.push(toToolItem(m));
        continue;
      }
      const g = out.get(anchor) ?? { anchorId: anchor, items: [], summary: '' };
      g.items.push(toToolItem(m));
      out.set(anchor, g);
      continue;
    }
    // agent 的正常消息（text/pass/image…）都算「最近一条」
    // ★ v1.22.6（#9）：归位到同段父消息下的子附件不抢占 anchor，避免 generate_image 先于 tool_result 落库
    //   或后续跳 tool_result 错挂到子气泡导致工具卡丢失
    const pid = m.body?.parentMsgId;
    const attachedToParent = !!pid && pid !== m.id && visibleKeys.has(`${m.sessionId ?? ''}\0${pid}`);
    if (m.senderKind === 'agent' && m.senderId && !attachedToParent) {
      lastAgentBySender.set(`${m.sessionId ?? ''}\0${m.senderId}`, m.id);
    }
  }

  // 算 summary
  for (const g of out.values()) {
    const names = [...new Set(g.items.map((i) => i.name))];
    const failed = g.items.filter((i) => !i.ok).length;
    const head = `调用了 ${g.items.length} 次工具`;
    const detail = names.length > 0 ? ` · ${names.join('、')}` : '';
    g.summary = failed > 0 ? `${head}${detail}（${failed} 次失败）` : `${head}${detail}`;
  }

  if (orphans.length > 0) {
    out.set('__orphan__', {
      anchorId: null,
      items: orphans,
      summary: `调用了 ${orphans.length} 次工具 · ${[...new Set(orphans.map((i) => i.name))].join('、')}（找不到归属）`,
    });
  }

  return out;
}

/**
 * 时间线渲染前的「整理」：把 tool_result 从主消息流里摘掉。
 *
 * ★ 为什么摘：它要变成挂在 agent 气泡下面的折叠项，而不是自己占一行。
 *   不摘的话屏幕上会同时出现「折叠项」和「独立气泡」两份，更难理解。
 *
 * ★ 为什么整段摘：「这一段会话里的工具记录」这个概念按 session 算最自然
 *   （分叉出来的段不该显示父段的工具调用）。
 */
export function splitToolResults(messages: Message[]): { visible: Message[]; tools: Message[] } {
  const visible: Message[] = [];
  const tools: Message[] = [];
  for (const m of messages) (isToolResult(m) ? tools : visible).push(m);
  return { visible, tools };
}
