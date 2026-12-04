// 局域网令牌：从 URL 片段取、存本地、换 cookie（DESIGN §11.3 / §25）
//
// ★ 为什么令牌放 URL **片段**（#token=）而不是查询串（?token=）：
//   片段不会发给服务器，所以它不会出现在服务端的任何日志里，
//   也不会出现在浏览器的 Referer 里。抄家里的地址发给自己，也只泄露给你发的那个人。
//
// Created by Zhili
// Executive Produced by June
const STORAGE_KEY = 'podchat.lan.token';

/** 把地址栏里的 `#token=xxx` 取出来存好，并**立刻擦掉**它（别留在肉眼可见的地方） */
export function captureTokenFromUrl(): string | null {
  const hash = location.hash || '';
  const m = /(?:^#|&)token=([A-Za-z0-9_-]{8,})/.exec(hash);
  if (m?.[1]) {
    try {
      localStorage.setItem(STORAGE_KEY, m[1]);
    } catch {
      /* 隐私模式下 localStorage 会抛，忽略即可：这一次仍然能用 */
    }
    // 擦掉片段：地址栏干净了，刷新也不会再走一遍
    history.replaceState(null, '', location.pathname + location.search);
    return m[1];
  }
  return null;
}

export function storedToken(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function forgetToken(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * 用令牌换一个 HttpOnly cookie。
 *
 * ★ 为什么不干脆每次请求都带 `Authorization` 头：
 *   `<img src="/api/blobs/...">`、`<a download>` 这类浏览器原生标签**加不了自定义头**，
 *   而头像、附件图、导出下载全走这条路。cookie 是它们唯一的出路。
 */
export async function exchangeToken(token: string): Promise<boolean> {
  const res = await fetch('/api/lan/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  return res.ok;
}

/** 本进程到底要不要令牌（这个探针故意不要令牌，不然第一次开路都问不出来） */
export async function lanRequired(): Promise<{ required: boolean; binding: 'loopback' | 'lan' }> {
  try {
    const res = await fetch('/api/lan/required');
    if (!res.ok) return { required: false, binding: 'loopback' };
    return (await res.json()) as { required: boolean; binding: 'loopback' | 'lan' };
  } catch {
    return { required: false, binding: 'loopback' };
  }
}
