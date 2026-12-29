// R3a C13 刹车代际与 Dekker 准入控制（DESIGN-20261213-r3a-outbound-abort-draft.md v5.1 §3.3）
//
// 单进程前提：PodChat 为单机单进程服务，getChat / updateChat 基于 node:sqlite 同步执行。
// 写端（engageChatBrake）与读端（先注册活跃表 → 紧接同步 isChatBraked）两步之间零 await，
// 配合单调品牌类型 BrakeEpoch 彻底消灭 TOCTOU 竞态与快速 on→off 旧任务复活。
//
// Created by Zhiyu
// Executive Produced by June
import path from 'node:path';
import { appRoot, dataDir } from '../config.js';
import { chatRules, getChat, getMessage, updateMessageBody, updateMessageStatus } from './repo.js';
import { safeModeActive } from './safe.js';
import { emit } from './bus.js';
import { toMessageDtoForWire } from './dto.js';
import type { TurnResult } from './turn/types.js';

/** 品牌类型：生产代码仅可由入口同步块调用 currentBrakeEpoch(chatId) 产出，下游只许必填透传 */
export type BrakeEpoch = number & { readonly __brand: 'BrakeEpoch' };

const chatBrakeEpoch = new Map<string, number>();
const deletingChats = new Set<string>();
const deletingSessions = new Set<string>();

export function markChatDeleting(chatId: string): void {
  deletingChats.add(chatId);
}

export function unmarkChatDeleting(chatId: string): void {
  deletingChats.delete(chatId);
}

export function isChatDeleting(chatId: string): boolean {
  return deletingChats.has(chatId);
}

export function markSessionDeleting(sessionId: string): void {
  deletingSessions.add(sessionId);
}

export function unmarkSessionDeleting(sessionId: string): void {
  deletingSessions.delete(sessionId);
}

export function isSessionDeleting(sessionId: string): boolean {
  return deletingSessions.has(sessionId);
}

export interface BrakeControlTestHooks {
  /** 仅用于常驻变异回归测试：临时跳过 epoch 比较 */
  skipEpochCheck?: boolean;
}

let testHooks: BrakeControlTestHooks | null = null;

function assertIsolatedTestGate(): void {
  const tmpRoot = path.resolve(appRoot(), 'tmp');
  const resolvedData = path.resolve(dataDir());
  const rel = path.relative(tmpRoot, resolvedData);
  const inTmp = !rel.startsWith('..') && !path.isAbsolute(rel);
  if (process.env.PODCHAT_TEST !== '1' || !inTmp) {
    throw new Error('test hooks disabled outside isolated test');
  }
}

export function setBrakeControlTestHooks(hooks: BrakeControlTestHooks | null): void {
  if (hooks === null) {
    testHooks = null;
    return;
  }
  assertIsolatedTestGate();
  testHooks = { ...hooks };
}

/** 仅限测试文件在双门禁下构造任意 BrakeEpoch（AST C5 禁止生产目录引用） */
export function mintBrakeEpochForTest(n: number): BrakeEpoch {
  assertIsolatedTestGate();
  return n as BrakeEpoch;
}

/**
 * 读取当前群的刹车代际。
 * ★ AST C5 白名单约束：生产代码中仅允许在入口同步块（sendUserMessage / retryMessage / continueMessage / ext.ts 开轮同步入口）调用。
 */
export function currentBrakeEpoch(chatId: string): BrakeEpoch {
  return (chatBrakeEpoch.get(chatId) ?? 0) as BrakeEpoch;
}

/** 仅由 engageChatBrake 在同步落库 safe_mode=true 之后立即调用，单调递增永不回退 */
export function bumpBrakeEpoch(chatId: string): BrakeEpoch {
  const next = (chatBrakeEpoch.get(chatId) ?? 0) + 1;
  chatBrakeEpoch.set(chatId, next);
  return next as BrakeEpoch;
}

/** 仅用于单测清理进程内 epoch 条目；生产删除路径绝不调用 */
export function dropBrakeEpoch(chatId: string): void {
  chatBrakeEpoch.delete(chatId);
}

/**
 * 同步判定当前群是否处于刹车态、删除态或传入代际已过期（零 await）。
 * 即使刹车已被迅速解除（safe_mode=false），旧代任务仍因 epoch 不匹配被永久拦截。
 */
export function isChatBraked(chatId: string, expectedEpoch?: BrakeEpoch): boolean {
  if (expectedEpoch !== undefined && !testHooks?.skipEpochCheck) {
    const nowEpoch = chatBrakeEpoch.get(chatId) ?? 0;
    if (nowEpoch !== expectedEpoch) return true;
  }
  if (deletingChats.has(chatId)) return true;
  try {
    const fresh = getChat(chatId);
    if (!fresh) return true;
    return safeModeActive(chatRules(fresh));
  } catch {
    return false;
  }
}

/** 尚未进入 stream_start 被刹车中止时的空体占位收尾（不发孤立 stream_end，不进 L1、不卡摘要水位线） */
export function abortBeforeStream(chatId: string, agentId: string, msgId: string): TurnResult {
  try {
    const cur = getMessage(msgId);
    if (cur && (cur.status === 'queued' || cur.status === 'streaming')) {
      updateMessageStatus(msgId, 'aborted');
      if (!String(cur.body.text ?? '').trim()) {
        updateMessageBody(msgId, { text: '', placeholder: true }, cur.usage);
      }
      const m = getMessage(msgId);
      if (m) emit({ t: 'message', chatId, msg: toMessageDtoForWire(m)! });
      emit({ t: 'message_status', chatId, msgId, status: 'aborted', reason: 'aborted' });
    }
  } catch {
    /* 群已删时忽略 */
  }
  emit({ t: 'typing', chatId, agentId, on: false });
  emit({ t: 'presence', agentId, state: 'idle' });
  return { ok: false, status: 'aborted', text: '', usage: null, pass: false };
}
