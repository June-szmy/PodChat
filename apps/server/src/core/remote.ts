// 远程访问模式（DESIGN-20261218-remote-access-draft.md v2.2 · 2026-12-18）
//
// 一个默认关闭的外部 HTTPS origin：经云端反代 / 隧道到达 PodChat 时，
// Host / Origin 只认它；开启期间所有 API / WS（含回环）都要令牌。
//
// 配置是 settings 表里一行 JSON：remote.access = { v: 1, enabled, origin }
//   - 单行写入 → 不存在两个键只写进去一半
//   - enabled 是「库里保存的开关」，active 是「本进程实际生效」
//   - origin 只接受 https://host[:port]；规范成 URL.origin（默认端口去掉、host 小写）
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';

export const REMOTE_ACCESS_KEY = 'remote.access';

export type RemoteProblem = '' | 'REMOTE_ORIGIN_INVALID' | 'REMOTE_CONFIG_INVALID';

export interface RemoteStatus {
  /** 库里保存的开关值（坏 JSON 时为 false） */
  enabled: boolean;
  /** 有效时为归一化 origin；坏 origin 时保留原值，UI 可显示 */
  origin: string;
  /** 本进程实际是否处于远程访问模式 */
  active: boolean;
  problem: RemoteProblem;
}

export class RemoteAccessInputError extends Error {
  readonly code: 'REMOTE_ORIGIN_INVALID' | 'REMOTE_CONFIG_INVALID';
  constructor(code: 'REMOTE_ORIGIN_INVALID' | 'REMOTE_CONFIG_INVALID', message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * 只收 `https://host[:port]`（允许省略尾斜杠），返回 URL.origin。
 * 拒：http / 带路径（除 `/`）/ 查询 / 片段 / userinfo / 通配符 / 空 host。
 * URL 会把默认端口去掉、host 转小写、IDN 转 punycode——同一个站只有一种写法。
 */
export function normalizeRemoteOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.username !== '' || u.password !== '') return null;
  if (u.pathname !== '/') return null;
  if (u.search !== '' || u.hash !== '') return null;
  if (!u.hostname || u.hostname.includes('*')) return null;
  return u.origin;
}

interface ParsedRemote {
  enabled: boolean;
  origin: string;
  normalized: string;
  problem: RemoteProblem;
}

export function readRemoteAccess(): ParsedRemote {
  const row = getSetting(REMOTE_ACCESS_KEY)?.plain;
  if (!row) return { enabled: false, origin: '', normalized: '', problem: '' };
  let obj: unknown;
  try {
    obj = JSON.parse(row);
  } catch {
    return { enabled: false, origin: '', normalized: '', problem: 'REMOTE_CONFIG_INVALID' };
  }
  if (!obj || typeof obj !== 'object') return { enabled: false, origin: '', normalized: '', problem: 'REMOTE_CONFIG_INVALID' };
  const o = obj as { v?: unknown; enabled?: unknown; origin?: unknown };
  if (o.v !== 1 || typeof o.enabled !== 'boolean' || typeof o.origin !== 'string') {
    return { enabled: false, origin: '', normalized: '', problem: 'REMOTE_CONFIG_INVALID' };
  }
  if (!o.enabled) return { enabled: false, origin: o.origin, normalized: '', problem: '' };
  const norm = normalizeRemoteOrigin(o.origin);
  if (!norm) return { enabled: true, origin: o.origin, normalized: '', problem: 'REMOTE_ORIGIN_INVALID' };
  return { enabled: true, origin: norm, normalized: norm, problem: '' };
}

// ---------------------------------------------------------------- 进程内快照

let savedEnabled = false;
let savedOrigin = '';
let activeOrigin = '';
let problem: RemoteProblem = '';

function applyRemote(parsed: ParsedRemote): void {
  savedEnabled = parsed.enabled;
  savedOrigin = parsed.origin;
  problem = parsed.problem;
  activeOrigin = parsed.enabled && !parsed.problem ? parsed.normalized : '';
}

/** 启动时读一次库；坏配置降级为未激活并 WARN（不崩、不覆写库）。 */
export function bootRemoteAccess(log: (...args: unknown[]) => void = console.warn): void {
  const cfg = readRemoteAccess();
  applyRemote(cfg);
  if (cfg.problem === 'REMOTE_CONFIG_INVALID') {
    log('[remote] remote.access 配置损坏（不是 v1 JSON），按未启用处理');
  } else if (cfg.problem === 'REMOTE_ORIGIN_INVALID') {
    log(`[remote] 远程访问地址无效（只接受 https://host[:port]）：${cfg.origin === '' ? '（空）' : cfg.origin}；按未启用处理`);
  }
}

export function remoteActive(): boolean {
  return activeOrigin !== '';
}

export function remoteOrigin(): string {
  return activeOrigin;
}

/** 当前生效 origin 的 hostname（小写、无方括号）；未激活时返回 ''。 */
export function remoteHost(): string {
  if (!activeOrigin) return '';
  let h = new URL(activeOrigin).hostname.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h;
}

/** Host 头 / URL host 只取主机部分：去端口、去方括号、小写；保留尾点（尾点与不带尾点是两个名字）。 */
export function hostOnly(value: string | undefined | null): string {
  let s = (value ?? '').trim();
  if (!s) return '';
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end > 0) s = s.slice(1, end);
    else s = s.slice(1);
  } else {
    const colon = s.indexOf(':');
    if (colon >= 0) s = s.slice(0, colon);
  }
  return s.toLowerCase();
}

/**
 * 请求的 Host 是不是已配置的远程 host。
 * remoteHost() 只在远程模式激活时非空，所以未激活时恒 false。
 */
export function isRemoteHostHeader(hostHeader: string | undefined | null): boolean {
  const want = remoteHost();
  if (!want) return false;
  return hostOnly(hostHeader) === want;
}

export function getRemoteStatus(): RemoteStatus {
  return { enabled: savedEnabled, origin: savedOrigin, active: remoteActive(), problem };
}

export interface RemoteUpdateResult {
  changed: boolean;
  status: RemoteStatus;
}

/**
 * 校验 → 单行写库 → 换内存快照，全程同步（无 await）。
 * - 任何校验失败抛 RemoteAccessInputError；库和内存都不动。
 * - 关闭时保留已有/新给的合法 origin，方便下次开启不用重填。
 */
export function updateRemoteAccess(input: { enabled?: unknown; origin?: unknown }): RemoteUpdateResult {
  if (!input || typeof input !== 'object' || typeof input.enabled !== 'boolean') {
    throw new RemoteAccessInputError('REMOTE_CONFIG_INVALID', 'enabled 必须是布尔值');
  }
  const beforeActive = activeOrigin;
  const cur = readRemoteAccess();
  const nextEnabled = input.enabled;
  const hasOrigin = input.origin !== undefined;
  let nextOrigin = '';
  if (nextEnabled) {
    const raw = hasOrigin ? input.origin : cur.origin;
    const norm = normalizeRemoteOrigin(raw);
    if (!norm) throw new RemoteAccessInputError('REMOTE_ORIGIN_INVALID', '只接受 https:// 开头的域名或 IP（可带端口；不能带路径、查询串或账号密码）');
    nextOrigin = norm;
  } else {
    if (hasOrigin) {
      if (typeof input.origin !== 'string') throw new RemoteAccessInputError('REMOTE_ORIGIN_INVALID', 'origin 必须是字符串');
      const s = input.origin.trim();
      if (s) {
        const norm = normalizeRemoteOrigin(s);
        if (!norm) throw new RemoteAccessInputError('REMOTE_ORIGIN_INVALID', '只接受 https:// 开头的域名或 IP（可带端口；不能带路径、查询串或账号密码）');
        nextOrigin = norm;
      } else {
        nextOrigin = '';
      }
    } else {
      nextOrigin = cur.origin;
    }
  }
  setSetting(REMOTE_ACCESS_KEY, { plain: JSON.stringify({ v: 1, enabled: nextEnabled, origin: nextOrigin }) });
  const nextActive = nextEnabled ? nextOrigin : '';
  savedEnabled = nextEnabled;
  savedOrigin = nextOrigin;
  problem = '';
  activeOrigin = nextActive;
  return { changed: beforeActive !== nextActive, status: getRemoteStatus() };
}
