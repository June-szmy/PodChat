// 左栏布局（v0.21.12）：两模式二选一
//
// Created by Zhili
// Executive Produced by June
//
// ★ 为什么单独一个 key（`ui.chat_layout`）而不是塞进 `ui.prefs`：
//   稿子定的是这个 key（评审 4:0 反对把它和别的开关合并成一个大对象）；
//   而且它的取值域和 `ui.prefs` 那堆布尔/枚举不同 —— 独立 key 好写好读，
//   以后想扩成三模式（比如「按最后活跃 / 按未读」）也不用动别人的结构。
//
// ★ 存服务端不存 localStorage：换设备打开要跟着人走（同 `ui.prefs` 的理由）。
//
// ★ 零 schema：值就是一段字符串，落在 `settings.value_plain`。
import { getSetting, setSetting } from './repo.js';

export type ChatLayout = 'flat' | 'grouped';

const KEY = 'ui.chat_layout';

/** 默认 `grouped`（六月定：分私聊/群聊是主用法） */
export const DEFAULT_CHAT_LAYOUT: ChatLayout = 'grouped';

const LAYOUTS: ChatLayout[] = ['flat', 'grouped'];

export function readChatLayout(): ChatLayout {
  const row = getSetting(KEY);
  const raw = (row?.plain ?? '').trim();
  return LAYOUTS.includes(raw as ChatLayout) ? (raw as ChatLayout) : DEFAULT_CHAT_LAYOUT;
}

/**
 * 写布局。
 * ★ 非法值**不抛错、不静默存**：原样返回当前值，让调用方自己比对
 *   （抛错会让一个界面偏好把路由打成 500，不值得）。
 */
export function writeChatLayout(raw: unknown): ChatLayout {
  const v = String(raw ?? '').trim() as ChatLayout;
  if (!LAYOUTS.includes(v)) return readChatLayout();
  setSetting(KEY, { plain: v });
  return v;
}
