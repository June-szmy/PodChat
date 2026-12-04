// 撤回（v0.21.4）：本地软删 + 「已撤回」占位
//
// ★ 为什么单独一个文件：判据要能被验收直接 import（和 `timeline` / `toolcards` / `autolock` 同一个路子）。
//
// ★ 现场（2026-11-23 六月报的「撤回按钮点了也没撤回」）：
//   路由一直在，`recallMessage()` 也真的把 `deleted` 置了 1 —— 可是
//   ① 前端 `recall()` 只发请求、**不改本地状态**，界面当然没反应；
//   ② 列表接口按 `deleted = 0` 过滤，重开会话时整条**直接消失**，
//      `MessageBubble` 里那段「（已撤回）」是死代码；
//   ③ WS 推的是 `message_status`（status 还是 done），前端只认 status，看不出被撤回。
//   三处都不报错，所以「全绿」跟这件事从来没关系。
//
// Created by Zhili
// Executive Produced by June

/** 自己发的消息的撤回窗口：2 分钟（对齐 QQ） */
export const RECALL_WINDOW_MS = 2 * 60_000;

export type RecallDenyReason = 'not_found' | 'already_recalled' | 'too_late';

export interface RecallDecision {
  ok: boolean;
  reason?: RecallDenyReason;
  /** 给人看的一句话（路由直接回给前端，别让界面自己猜） */
  message?: string;
}

/**
 * 能不能撤回。
 *
 * ★ 窗口只管**自己发的**：agent 的消息是本地记录，任何时候都能收回（它不是别人的号）。
 *   这条口径写进 DESIGN §10.3 的注脚，验收里也有正反两条断言。
 */
export function canRecall(input: {
  exists: boolean;
  deleted: boolean;
  mine: boolean;
  createdAt: number;
  now?: number;
}): RecallDecision {
  if (!input.exists) return { ok: false, reason: 'not_found', message: '消息不存在' };
  if (input.deleted) return { ok: false, reason: 'already_recalled', message: '这条已经撤回了' };
  if (input.mine) {
    const now = input.now ?? Date.now();
    if (now - input.createdAt > RECALL_WINDOW_MS) {
      return {
        ok: false,
        reason: 'too_late',
        message: `自己发的消息超过 ${RECALL_WINDOW_MS / 60_000} 分钟就不能撤回了（这是 QQ 的规矩，避免翻旧账）`,
      };
    }
  }
  return { ok: true };
}
