// 局域网访问模式（DESIGN §11.3 / §25）：配置、令牌、地址判定、爆破限流
//
// ★ 为什么单开一个模块而不是塞进 app.ts：
//   「谁能访问」这件事有三处要用（HTTP 钩子、WS 握手、/api/lan 端点），
//   而它又必须能被验收脚本单独验（起一个 LAN 模式的进程，从回环地址打过去）。
//   判定逻辑和 HTTP 框架解耦，才测得动。
//
// Created by Zhili
// Executive Produced by June
import crypto from 'node:crypto';
import os from 'node:os';
import { getSetting, setSetting } from './repo.js';

const ENABLED_KEY = 'lan.enabled';
const TOKEN_KEY = 'lan.token';

/** 令牌换来的会话 cookie（浏览器给 <img src> / <a download> 带不上 Authorization 头，只能靠它） */
export const COOKIE_NAME = 'podchat_lan';

export interface LanConfig {
  /** 库里存的「期望状态」——和本进程实际绑什么不是一回事（切换要重启） */
  enabled: boolean;
  token: string;
}

export function newToken(): string {
  // 32 字节 → base64url 43 字符。放 URL 片段的 #token= 里不用转义。
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * 读配置。**没令牌就当场生成一个**——设置页要能显示它，用户要能抄它，
 * 没有「令牌不存在」这个中间态。
 */
export function readLanConfig(): LanConfig {
  const enabled = getSetting(ENABLED_KEY)?.plain === '1';
  let token = getSetting(TOKEN_KEY)?.plain ?? '';
  if (!token || token.length < 16) {
    token = newToken();
    setSetting(TOKEN_KEY, { plain: token });
  }
  return { enabled, token };
}

export function setLanEnabled(enabled: boolean): LanConfig {
  setSetting(ENABLED_KEY, { plain: enabled ? '1' : '0' });
  return readLanConfig();
}

export function rotateLanToken(): LanConfig {
  const next = newToken();
  setSetting(TOKEN_KEY, { plain: next });
  /**
   * ★★ v1.8.1（F3）：库里的令牌换了，内存里的 `activeToken` 也必须跟着换。
   *   以前只写库、`refreshActiveToken` 全仓零调用 —— 旧 Bearer/cookie 重启前一直有效，
   *   新令牌在 `/api/lan/auth` 换到 cookie 后立刻 401（设置页文案正好说反）。
   */
  refreshActiveToken(next);
  return readLanConfig();
}

/**
 * cookie 值 = sha256(令牌)。
 * 存哈希而不是令牌本身：**换令牌就等于作废所有已发出的 cookie**，
 * 而且数据库被瞄一眼也补不出一条能用的 cookie。
 */
export function tokenCookieValue(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function cookieMatches(cookieHeader: string | undefined, token: string): boolean {
  if (!cookieHeader || !token) return false;
  const want = tokenCookieValue(token);
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== COOKIE_NAME) continue;
    const got = part.slice(eq + 1).trim();
    // 定长比较：别用 === 逐字符短路（虽然时序攻击在这儿不现实，写了不亏）
    if (got.length !== want.length) return false;
    return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  }
  return false;
}

// ---------------------------------------------------------------- 进程实际状态

export type Binding = 'loopback' | 'lan';

let activeBinding: Binding = 'loopback';
let activeStrictLoopback = false;
let activeToken = '';

/**
 * 启动时调一次，把「本进程实际怎么绑的」定下来。
 * ★ 之后不再变——Fastify 已经 listen 在某个地址上了，
 *   改数据库里的开关只能影响**下一次**启动。所以设置页那句「需重启生效」是真的。
 */
export function activateLan(binding: Binding, token: string, strictLoopback: boolean): void {
  activeBinding = binding;
  activeToken = token;
  activeStrictLoopback = strictLoopback;
}

export function activeBindingOf(): Binding {
  return activeBinding;
}

export function lanActive(): boolean {
  return activeBinding === 'lan';
}

export function activeTokenOf(): string {
  return activeToken;
}

/** 测试钩子：PODCHAT_LAN_STRICT_LOOPBACK=1 时回环也要求令牌（验收要能从本机验「没令牌进不来」） */
export function strictLoopback(): boolean {
  return activeStrictLoopback;
}

export function refreshActiveToken(token: string): void {
  activeToken = token;
}

// ---------------------------------------------------------------- 地址判定

export function normalizeAddr(a?: string | null): string {
  if (!a) return '';
  let s = a.trim();
  if (s.startsWith('::ffff:')) s = s.slice(7);
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  return s;
}

export function isLoopbackAddress(a?: string | null): boolean {
  const s = normalizeAddr(a);
  return s === '::1' || s === '0:0:0:0:0:0:0:1' || s === '127.0.0.1' || s.startsWith('127.');
}

/**
 * 是不是「字面 IP 的私网地址」。
 *
 * ★ 只认**字面 IP**，不认域名 —— 这条正是 DNS rebinding 的挡板：
 *   攻击者用自己的域名解析到你的 192.168.x.x，Host 头就变成 `evil.com`，
 *   一眼就拦下来了。而手机输 `192.168.1.135:2333` 时 Host 是字面 IP，正常放行。
 */
export function isPrivateLiteral(host: string): boolean {
  const h = normalizeAddr(host).toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h === '::1') return true;
  if (h.includes(':')) {
    // IPv6：回环 / ULA(fc00::/7) / 链路本地(fe80::/10)
    return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb');
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false; // 不是字面 IPv4 → 是域名 → 拒
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 127) return true; // 回环
  if (a === 10) return true; // 10/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 169 && b === 254) return true; // 链路本地
  return false;
}

/** 本机主机名（含 .local 常见写法）在白名单里，方便用 `主机名:2333` 打开 */
function hostnameSet(): Set<string> {
  const raw = os.hostname().toLowerCase();
  const set = new Set<string>([raw]);
  if (!raw.includes('.')) set.add(`${raw}.local`);
  // Windows 的计算机名可能带大写 / 下划线，一并放行
  set.add(raw.replace(/[_\s]/g, '-'));
  return set;
}

/** Host 头是否放行（不含端口） */
export function isAllowedHost(host: string, lan: boolean): boolean {
  const h = normalizeAddr(host).toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h === '::1') return true;
  if (h === '127.0.0.1') return true;
  if (hostnameSet().has(h)) return true;
  // ★ 私网字面 IP 只在 LAN 模式下放行：本机模式压根没监听 0.0.0.0，
  //   放行它只会让「有人在本机跑了个 Bun 反代」这种场景多一条路。
  if (lan && isPrivateLiteral(h)) return true;
  return false;
}

// ---------------------------------------------------------------- 本机地址枚举

/**
 * 给用户抄的地址：**排除虚拟网卡**。
 *
 * ★ 这条是实机跑出来的：本机同时有 VMware 的 192.168.63.1 / 192.168.91.1，
 *   横幅和设置页把它们一起列出来，用户抄一条发给手机，手机根本连不上 ——
 *   那不是「地址错了」，是「这条地址压根不通」，反而更难排查。
 *   Node 的 networkInterfaces() 不给网卡描述，只能按名字前缀过滤（覆盖常见几种）。
 */
const VIRTUAL_IFACE = /^(VMware|VirtualBox|vEthernet|Loopback|TAP|Tailscale|ZeroTier|Hyper-V|docker|br-)/i;

/**
 * ★ 2026-12-07：光按网卡名过滤不够 —— 带 TUN 网卡的代理会把名字起成任意的
 *   （本机这台叫 `CordC`，地址 198.18.0.1/30），它既不在名字白名单里、又连不通，
 *   于是被当成「可抄地址」发给用户。这里按**地址段**兜一层：
 *   · 198.18.0.0/15 —— IANA 基准测试段，TUN 常占，永远不是真局域网；
 *   · 169.254.0.0/16 —— APIPA（拿不到 DHCP 时的自配地址），同网段设备互相打不通。
 */
function unusableLanAddr(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  return false;
}

export function localIPv4(): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_IFACE.test(name)) continue;
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && !unusableLanAddr(a.address)) out.push(a.address);
    }
  }
  return out;
}

/** 全部非回环 IPv4（含虚拟网卡）—— 调试/诊断用，别拿它给用户抄 */
export function allIPv4(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

/**
 * 给用户抄的 URL 列表。
 * ★ 带 `#token=`：片段不会发给服务器（不进任何日志），前端读出来存进 localStorage 再擦掉地址栏。
 */
export function lanUrls(port: number, token: string, urls?: string[]): string[] {
  return (urls ?? localIPv4()).map((ip) => `http://${ip}:${port}/#token=${token}`);
}

// ---------------------------------------------------------------- 爆破限流

const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 8;
const BLOCK_MS = 5 * 60 * 1000;

interface FailRec {
  n: number;
  first: number;
  until: number;
}

const failures = new Map<string, FailRec>();

/** 令牌错了：记一笔；返回是否已被临时封禁 */
export function noteAuthFailure(addr: string | undefined, now = Date.now()): { blocked: boolean; retryAfterMs: number } {
  const key = normalizeAddr(addr) || 'unknown';
  const rec = failures.get(key);
  if (!rec || now - rec.first > FAIL_WINDOW_MS) {
    failures.set(key, { n: 1, first: now, until: 0 });
    return { blocked: false, retryAfterMs: 0 };
  }
  rec.n += 1;
  if (rec.n >= FAIL_LIMIT) {
    rec.until = now + BLOCK_MS;
    rec.n = 0;
    rec.first = now;
    return { blocked: true, retryAfterMs: BLOCK_MS };
  }
  return { blocked: false, retryAfterMs: 0 };
}

/** 这个地址现在是否还在封禁期 */
export function authBlockedFor(addr: string | undefined, now = Date.now()): number {
  const key = normalizeAddr(addr) || 'unknown';
  const rec = failures.get(key);
  if (!rec || !rec.until) return 0;
  if (now >= rec.until) {
    failures.delete(key);
    return 0;
  }
  return rec.until - now;
}

export function clearAuthFailures(addr: string | undefined): void {
  failures.delete(normalizeAddr(addr) || 'unknown');
}

/** 测试用：清空限流表 */
export function resetAuthFailures(): void {
  failures.clear();
}
