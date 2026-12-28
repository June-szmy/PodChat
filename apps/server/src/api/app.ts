// 简易 HTTP 层：Fastify 实例 + 安全头（Host/Origin 校验 + 局域网令牌，DESIGN §11.3 / §25）
//
// Created by Zhili
// Executive Produced by June
import Fastify, { type FastifyInstance } from 'fastify';
import { isExtPath } from './ext.js';
import {
  COOKIE_NAME,
  activeBindingOf,
  activeTokenOf,
  authBlockedFor,
  clearAuthFailures,
  cookieMatches,
  isAllowedHost,
  isLoopbackAddress,
  lanActive,
  noteAuthFailure,
  normalizeAddr,
  strictLoopback,
  tokenCookieValue,
} from '../core/lan.js';

/** 不需要令牌的接口：登录本身，以及「我到底要不要令牌」这一个只回一个布尔值的探针 */
const AUTH_EXEMPT = new Set(['/api/lan/auth', '/api/lan/required']);

/** 头可能是数组（set-cookie 那种），统一压成单个字符串 */
function headerString(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v.join('; ');
  return v;
}

/** 从请求里取候选令牌：Authorization → 自定义头 → cookie → query */
export function tokenFromRequest(req: {
  headers: Record<string, string | string[] | undefined>;
  query?: unknown;
}): { token: string; via: 'header' | 'cookie' | 'query' | 'none' } {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    return { token: auth.replace(/^Bearer\s+/i, '').trim(), via: 'header' };
  }
  const custom = req.headers['x-podchat-token'];
  if (typeof custom === 'string' && custom.trim()) return { token: custom.trim(), via: 'header' };
  if (cookieMatches(headerString(req.headers['cookie']), activeTokenOf())) {
    return { token: activeTokenOf(), via: 'cookie' };
  }
  const q = req.query as { token?: string } | undefined;
  if (q && typeof q.token === 'string' && q.token) return { token: q.token, via: 'query' };
  return { token: '', via: 'none' };
}

/**
 * 这次请求需不需要令牌。
 *
 * ★ 判据是「**本进程实际怎么绑的**」，不是数据库里那个期望值 ——
 *   用户在设置页打开局域网但还没重启时，服务仍在回环上跑，此时要求令牌
 *   只会把用户自己锁在门外（而且他手里还没有那个令牌）。
 */
export function authRequiredFor(reqUrl: string): boolean {
  if (!lanActive() && !strictLoopback()) return false;
  // ★ v0.20：/api/ext/* 有自己的一套 key 认证，不吃局域网令牌（§3.4）。
  //   必须先规范化再判前缀 —— `/api/ext/../chats` 归一化后是 `/api/chats`，不能被误放行（E-14）。
  if (isExtPath(reqUrl)) return false;
  const path = reqUrl.split('?')[0] ?? '';
  if (!path.startsWith('/api/')) return false; // 静态壳子放行：不然连「输入令牌」的页面都打不开
  return !AUTH_EXEMPT.has(path);
}

/** 校验令牌与封禁；返回 null = 放行，否则返回该回给客户端的东西 */
export function checkLanAuth(req: {
  ip?: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  query?: unknown;
}): { status: number; body: Record<string, unknown> } | null {
  if (!authRequiredFor(req.url)) return null;

  // ★ 本机回环放行：局域网模式下「我在自己这台电脑上打开」不该被令牌挡。
  //   能用 127.0.0.1 打过来的，本来就有这台机器的权限，令牌对他没有增量防护。
  //   （PODCHAT_LAN_STRICT_LOOPBACK=1 可以让回环也要求令牌 —— 验收脚本靠它验真身。）
  if (!strictLoopback() && isLoopbackAddress(req.ip)) return null;

  const wait = authBlockedFor(req.ip);
  if (wait > 0) {
    return {
      status: 429,
      body: { error: 'LAN_RATE_LIMITED', message: `令牌连续错误，已临时封禁 ${Math.ceil(wait / 1000)} 秒`, retryAfterSec: Math.ceil(wait / 1000) },
    };
  }

  const fromHeaderOrCookie = tokenFromRequest({ headers: req.headers });
  const fromQuery = queryToken(req.url);
  const okHeader = validToken(fromHeaderOrCookie.token);
  const okQuery = validToken(fromQuery);

  if (!okHeader && !okQuery) {
    const r = noteAuthFailure(req.ip);
    if (r.blocked) {
      return {
        status: 429,
        body: { error: 'LAN_RATE_LIMITED', message: '令牌连续错误，已临时封禁 5 分钟', retryAfterSec: Math.ceil(r.retryAfterMs / 1000) },
      };
    }
    const hadAny = !!fromHeaderOrCookie.token || !!fromQuery;
    return {
      status: 401,
      body: {
        error: 'LAN_UNAUTHORIZED',
        message: hadAny ? '访问令牌不对' : '需要访问令牌（打开时用带 #token= 的地址）',
        hint: 'lan',
      },
    };
  }

  clearAuthFailures(req.ip);
  return null;
}

/**
 * 从原始 URL 里抠 `?token=`。
 *
 * ★ 为什么自己 parse 而不是读 `req.query`：
 *   `onRequest` 阶段 Fastify 还没解析查询串，`req.query` 恒为 `{}`。
 *   验收里「查询串带令牌也放行」那条就是这么假红过一次的 ——
 *   好在这套脚本的断言本来就要求它必须能红。
 */
export function queryToken(rawUrl: string): string {
  const q = rawUrl.indexOf('?');
  if (q < 0) return '';
  const params = new URLSearchParams(rawUrl.slice(q + 1));
  return params.get('token') ?? '';
}

function validToken(t: string): boolean {
  const want = activeTokenOf();
  return !!t && !!want && t.length === want.length && timingSafe(t, want);
}

function timingSafe(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function buildFastify(port: number, opts?: { isShuttingDown?: () => boolean }): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: 32 * 1024 * 1024,
    trustProxy: false,
  });

  // ★ 原始字节上传（拖拽发图 / 粘贴图片 / 自定义头像）：
  //   Fastify 默认只解析 JSON / 文本，图片会 415。这里把常见二进制类型接成 Buffer，
  //   上限跟 bodyLimit 一致（32MB）；真正的 5MB 图片限制在 /api/upload 里按类型再判一次。
  //   保留 application/json 与 text/* 的原生解析器不动 —— 加 'application/*' 会把 JSON 也吞掉。
  const asBuffer = (_req: unknown, body: Buffer, done: (err: Error | null, result?: Buffer) => void) => done(null, body);
  app.addContentTypeParser(['image/png', 'image/jpeg', 'image/webp', 'image/gif'], { parseAs: 'buffer' }, asBuffer);
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, asBuffer);
  /**
   * ★★ v0.14.1 修的 bug：上传白名单里写着 txt/md/csv/pdf/zip/json，但 Fastify 只认
   *   `text/plain`（自带解析器）和上面那几个图片类型 —— 其余全在**路由之前**就被 415 挡住。
   *   于是「白名单」只是一张纸：md / csv / pdf / zip 一个都传不上来（实测 415）。
   *   这里把它们接成 Buffer，和图片同一条路。
   *   ★ 不动 `application/json` 的全局解析器（那会把所有 API 的 JSON body 变成 Buffer）——
   *     JSON 文件走「前端带 `?mime=` + 路由把对象重新序列化」，见 routes.ts 的 /api/upload。
   */
  app.addContentTypeParser(['text/markdown', 'text/csv', 'application/pdf', 'application/zip'], { parseAs: 'buffer' }, asBuffer);

  app.addHook('onRequest', async (req, reply) => {
    const reqPath = (req.url ?? '').split('?')[0] ?? '';
    const isShutdownRoute = reqPath === '/api/shutdown';

    if (opts?.isShuttingDown?.() && reqPath !== '/api/health' && !isShutdownRoute) {
      reply.code(503).send({ error: 'SHUTTING_DOWN', message: '服务正在关闭' });
      return;
    }

    // ★ v1.19.0：/api/shutdown 自带最严格的三重安全门（回环 IP + 禁反代头 + 回环 Host + 拒任意 Origin + 32B token），
    //   这里直接放行进入路由自身校验，避免被通用 FORBIDDEN_HOST / checkLanAuth / CSRF 提前截成其他错误码。
    if (isShutdownRoute) {
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      return;
    }

    const lan = lanActive();

    // ---------- ① DNS rebinding 防护：Host 只认本机名 / 私网字面 IP（LAN 模式）
    const host = normalizeAddr((req.headers.host ?? '').split(':')[0]);
    if (!isAllowedHost(host, lan)) {
      reply.code(403).send({
        error: 'FORBIDDEN_HOST',
        message: lan
          ? `Host 头不被允许：${req.headers.host}（局域网模式只认字面私网 IP / 本机名，不认域名）`
          : `Host 头不被允许：${req.headers.host}`,
      });
      return;
    }

    // ---------- ② 局域网令牌：没它就 401，错误攒够就 429
    //   ★ 三种带法（Authorization / cookie / 查询串）都在 checkLanAuth 里判，
    //     查询串从 req.url 自己 parse —— onRequest 阶段 Fastify 还没解析 `req.query`。
    const denied = checkLanAuth({ ip: req.ip, url: req.url, headers: req.headers });
    if (denied) {
      if (denied.status === 429) reply.header('Retry-After', String((denied.body.retryAfterSec as number) ?? 300));
      reply.code(denied.status).send(denied.body);
      return;
    }

    // ---------- ③ CSRF：写操作校验 Origin 同源
    //   ★ v0.20：外部通道的写请求不带浏览器 Origin（脚本发的），跳过；它们靠 Bearer key 认证。
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !isExtPath(req.url)) {
      const origin = req.headers.origin;
      if (origin) {
        try {
          const u = new URL(origin);
          const originPortOk = u.port === String(port) || u.port === '';
          const okHost = isAllowedHost(u.hostname, lan) && originPortOk;
          if (!okHost) {
            reply.code(403).send({ error: 'CSRF', message: `Origin 不同源：${origin}` });
            return;
          }
        } catch {
          reply.code(403).send({ error: 'CSRF', message: 'Origin 头无法解析' });
          return;
        }
      }
    }

    // ---------- ④ 令牌换成 cookie：`<img src>` / `<a download>` 带不上自定义头
    if ((lanActive() || strictLoopback()) && !cookieMatches(headerString(req.headers['cookie']), activeTokenOf())) {
      const { token } = tokenFromRequest({ headers: req.headers });
      if (token && token === activeTokenOf()) {
        reply.header('Set-Cookie', `${COOKIE_NAME}=${tokenCookieValue(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
      }
    }

    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
  });

  /**
   * 查询串里的令牌（`/api/blobs/x.png?token=...`）已经在上面 ② 里判过了 ——
   * 这里不再补一遍。留这条注释是因为**第一版真的写成了 preHandler**：
   * 那时 onRequest 只登记头令牌，把查询串留给 preHandler，结果两处的限流计数各算各的，
   * 「连错 8 次就该封」变成了「要错 16 次」。一个判定逻辑只能有一处。
   */

  return app;
}
