// 外部钥匙的纯函数（v1.5.1）：列表过滤 / 撤销计数 / 409 冲突识别
//
// 为什么抽成纯函数而不是写在 ExternalTab 里：界面上「看不见已撤销」这件事
// 只能靠渲染断言验，而渲染要能单独实例化——组件里混着 fetch 与 state 就验不动。
//
// ★ 撤销判据一律用 `revokedAt == null`（宽松等于），不要写 `!k.revokedAt`：
//   软撤销的时间戳是毫秒整数，`0` 也是一个合法的「已撤销」值，falsy 判断会把它放行。
//
// Created by Zhili
// Executive Produced by June

export interface KeyLite {
  id?: string;
  prefix: string;
  name: string | null;
  createdAt?: number;
  lastUsedAt: number | null;
}

/** 列表要显示的钥匙：默认只留未撤销的；`showRevoked=true` 时原样全量。 */
export function visibleKeys<T extends { revokedAt: number | null }>(keys: T[], showRevoked: boolean): T[] {
  return showRevoked ? keys.slice() : keys.filter((k) => k.revokedAt == null);
}

/** 已撤销的条数（勾标签上的计数与它必须一致）。 */
export function revokedCount(keys: { revokedAt: number | null }[]): number {
  let n = 0;
  for (const k of keys) if (k.revokedAt != null) n += 1;
  return n;
}

/**
 * 把 `POST /api/external/keys` 的失败响应翻成「要不要显示冲突面板」。
 *
 * ★ 只认 409 + `EXT_KEY_EXISTS`：其它 4xx/5xx（比如 agentId 不对、通道关着）
 *   必须走普通错误条，不能被当成「已有钥匙」—— 那样用户会点「仍要新建」然后还是失败。
 */
export function pickKeyConflict(status: number | undefined, body: unknown): { conflict: boolean; existing: KeyLite[] } {
  const b = body as { error?: string; existing?: KeyLite[] } | null | undefined;
  if (status !== 409 || b?.error !== 'EXT_KEY_EXISTS') return { conflict: false, existing: [] };
  return { conflict: true, existing: Array.isArray(b.existing) ? b.existing : [] };
}