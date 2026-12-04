// 表情映射表的前端状态（v0.22）：拉一次、订阅、跨标签页刷新
//
// ★ 为什么单独一个模块而不是塞进 `store.ts`：
//   ① 它要的是「订阅」而不是「整棵 store 重渲」—— 气泡里每个 `<Markdown>` 都要这张表，
//      扔进 zustand 会让每次 `set()` 都触发全部气泡重渲；
//   ② 它是**渲染层**的事（跟 `store` 里的会话/消息状态没关系），验收也能单独 import。
//
// ★ 失效的三条路（缺一条就会出现「改了表情，历史气泡不动」）：
//   ① 启动：`useStickerIndex()` 第一次订阅时拉一次；
//   ② 本标签页改表情：`StickerTab` / `StickerPicker` 写完直接调 `refreshStickers()`；
//   ③ 别的标签页改表情：服务端广播 WS `stickers_changed` → `store.ts` 里调 `refreshStickers()`。
//
// Created by Zhili
// Executive Produced by June
import { useSyncExternalStore } from 'react';
import { api } from './api.ts';
import type { StickerDto } from './types.ts';
import { EMPTY_STICKER_INDEX, buildStickerIndex, type StickerIndex } from './stickermd.ts';

let index: StickerIndex = EMPTY_STICKER_INDEX;
let version = 0;
let loaded = false;
let inflight: Promise<void> | null = null;
const subs = new Set<() => void>();

/** 当前映射表（`useSyncExternalStore` 的快照；引用只在刷新时换） */
export function getStickerIndex(): StickerIndex {
  return index;
}

/**
 * 订阅（React 用）。
 *
 * ★ 第一次订阅顺手拉一次；失败不抛（表情列表拉不到就退化成「正文里显示 `[标签]` 原文」，
 *   比整个聊天页白屏好）。下次有 WS 事件或用户再进设置页会重试。
 */
export function subscribeStickers(fn: () => void): () => void {
  subs.add(fn);
  void ensureStickers();
  return () => {
    subs.delete(fn);
  };
}

/** 拉一次映射表（并发去重） */
export function refreshStickers(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await api.stickers();
      index = buildStickerIndex(r.stickers as StickerDto[], ++version);
      loaded = true;
      for (const fn of [...subs]) fn();
    } catch {
      /* 拉不到就保持旧表（首次则是空表）；下次事件再试 */
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** 还没加载过就加载一次（幂等） */
export function ensureStickers(): Promise<void> {
  if (loaded) return Promise.resolve();
  return refreshStickers();
}

/** 组件里用：映射表变了会自动重渲（气泡的 memo 也拦不住它，因为 props 里的 index 换了） */
export function useStickerIndex(): StickerIndex {
  return useSyncExternalStore(subscribeStickers, getStickerIndex, getStickerIndex);
}

/**
 * 测试 / 验收用的直接注入（产品代码不用）。
 * ★ 传 `null` 恢复成空表 —— 验收要能构造「只有 A 有的一张私有表情」这种局面。
 */
export function __setStickerIndexForTest(list: StickerDto[] | null): void {
  index = list ? buildStickerIndex(list, ++version) : EMPTY_STICKER_INDEX;
  loaded = list !== null;
  for (const fn of [...subs]) fn();
}
