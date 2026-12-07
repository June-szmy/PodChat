// 「这句话是谁说的」—— 给**门控 prompt** 用的说话人名。
//
// 为什么单独一个文件（v1.7.4）：
//   `context.ts` 里那份（`lookupSender()` + `【名字·外部】`）是给**原文窗**用的，
//   而门控在另一处拼 prompt（`orchestrator.ts` 的 `runGate`），两边口径必须一致。
//   抽出来是为了能单独断言「查不到 agent 时不许回落到 ULID」这条边界，不用起整台服务。
//
// 病灶（2026-12-07 查证）：`runGate` 原来直接拼 `m.sender_id`，门控模型看到
//   `01M8ZQ9QM8NHS1DSGZCE65WKQ：…`，判「要不要接这句」时拿不到说话人。
//
// Created by Zhili
// Executive Produced by June
import { userName } from './user.js';
import { getAgent } from './repo.js';

/**
 * 门控 prompt 里的说话人名。
 *
 * | 来源 | 显示 |
 * |---|---|
 * | 用户 | `userName()` |
 * | 自己 | `我` |
 * | 其他 agent（含外部） | 名字 / `【名字·外部】` |
 * | 查不到（agent 已删 / 无 sender_id） | `某人`（**不**回落到 ULID） |
 */
export function gateSpeaker(m: { sender_kind: string; sender_id: string | null }, selfId: string): string {
  if (m.sender_kind === 'user') return userName();
  if (m.sender_id === selfId) return '我';
  const a = m.sender_id ? getAgent(m.sender_id) : null;
  if (!a) return '某人';
  return a.kind === 'external' ? `【${a.name}·外部】` : a.name;
}
