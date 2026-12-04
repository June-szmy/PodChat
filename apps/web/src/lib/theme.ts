// 外观：浅色 / 夜间（深灰）/ 跟随系统（v0.14.3）
//
// ★ 两处落盘，各管一件事：
//   - 服务端 `ui.prefs.theme` 是真源（换设备也一致）；
//   - localStorage 只是**首屏缓存** —— 等 bootstrap 回来再切会导致白屏闪一下，
//     所以 main.tsx 在 render 之前先用缓存值把 data-theme 挂上。
//
// ★ 为什么不用 `[data-theme='auto']`：CSS 里只认 light / dark 两个实际值，
//   auto 在 JS 里解析成 dark 或 light（取决于 prefers-color-scheme）。
//
// Created by Zhili
// Executive Produced by June
import type { ThemeMode } from './types.ts';

const KEY = 'podchat.theme';

export function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'auto') {
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  }
  return mode;
}

/** 立刻把主题挂到 <html data-theme> 上 */
export function applyTheme(mode: ThemeMode): void {
  const resolved = resolveTheme(mode);
  const root = document.documentElement;
  if (resolved === 'dark') root.dataset.theme = 'dark';
  else delete root.dataset.theme;
  // 让浏览器原生控件（滚动条、select、输入光标）跟着切
  root.style.colorScheme = resolved;
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    /* 隐私模式下写不了，不影响本次生效 */
  }
}

/** 首屏用的缓存值：默认浅色（和以前的观感一致） */
export function cachedTheme(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'light' || v === 'dark' || v === 'auto') return v;
  } catch {
    /* 忽略 */
  }
  return 'light';
}

/** 跟随系统时，系统切了要跟着变；返回清理函数 */
export function watchTheme(mode: ThemeMode): () => void {
  if (mode !== 'auto' || typeof window.matchMedia !== 'function') return () => undefined;
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = () => applyTheme('auto');
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}
