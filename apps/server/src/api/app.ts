// 简易 HTTP 层：Fastify 实例 + 安全头（Host/Origin 校验 + 局域网/远程令牌，DESIGN §11.3 / §25 / §25.8）
//
// Created by Zhili
// Executive Produced by June
import Fastify, { type FastifyInstance } from 'fastify';
import {
  hostAllowed,
  isExtPath,
  loopbackFree,
  needsToken,
  originAllowed,
  tokenFromRequest,
  tokensEqual,
  verifyCredentialWithLimit,
} from './access.js';
import { COOKIE_NAME, activeTokenOf, cookieMatches, lanActive, strictLoopback, tokenCookieValue } from '../core/lan.js';
import { isRemoteHostHeader, remoteActive } from '../core/remote.js';

export { tokenFromRequest };

/** 头可能是数组（set-cookie 那种），统一压成单个字符串 */
function headerString(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v.join('; ');
  return v;
}

/** 兼容旧导出：这条 URL 要不要令牌（唯一口径在 access.ts 的 needsToken）。 */
export function authRequiredFor(reqUrl: string): boolean {
  return needsToken(reqUrl);
}

/** 校验令牌与封禁；返回 null = 放行，否则返回该回给客户端的东西 */
export function checkLanAuth(req: {
  ip?: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  query?: unknown;
}): { status: number; body: Record<string, unknown> } | null {
  if (!needsToken(req.url)) return null;
  // 回环免令牌只属于非远程、非严格测试的旧形态；远程激活时回环与隧道同一套令牌。
  if (loopbackFree(req.ip)) return null;

  const r = verifyCredentialWithLimit({ headers: req.headers, url: req.url }, req.ip);
  if (r.ok) return null;
  if (r.status === 429) {
    const sec = r.retryAfterSec ?? 300;
    return {
      status: 429,
      body: { error: 'LAN_RATE_LIMITED', message: `令牌连续错误，已临时封禁 ${sec} 秒`, retryAfterSec: sec },
    };
  }
  return {
    status: 401,
    body: {
      error: 'LAN_UNAUTHORIZED',
      message: r.hadAny ? '访问令牌不对' : '需要访问令牌（打开时用带 #token= 的地址）',
      hint: 'lan',
    },
  };
}

export function buildFastify(port: number): FastifyInstance {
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
    // ---------- ① DNS rebinding 防护：Host 只认本机名 / 私网字面 IP（LAN）/ 配置的远程 host
    if (!hostAllowed(req.headers.host)) {
      reply.code(403).send({
        error: 'FORBIDDEN_HOST',
        message: remoteActive()
          ? `Host 头不被允许：${req.headers.host}（远程访问模式只认配置的远程 host 和本机名）`
          : lanActive()
            ? `Host 头不被允许：${req.headers.host}（局域网模式只认字面私网 IP / 本机名，不认域名）`
            : `Host 头不被允许：${req.headers.host}`,
      });
      return;
    }

    // ---------- ①b 远程 Host 不开放外部自动化面：/api/ext/* 只允许本机 Host 调用
    if (isRemoteHostHeader(req.headers.host) && isExtPath(req.url)) {
      reply.code(403).send({
        error: 'REMOTE_EXT_DISABLED',
        message: '远程访问模式只开放 Web UI；/api/ext/* 只能通过本机 Host 调用',
      });
      return;
    }

    // ---------- ② 令牌：HTTP / WS / auth 共用 access.ts 的判定与限流
    const denied = checkLanAuth({ ip: req.ip, url: req.url, headers: req.headers });
    if (denied) {
      if (denied.status === 429) reply.header('Retry-After', String((denied.body.retryAfterSec as number) ?? 300));
      reply.code(denied.status).send(denied.body);
      return;
    }

    // ---------- ③ CSRF：写操作校验 Origin 同源（远程 Host 只认配置的精确 origin）
    //   ★ v0.20：外部通道的写请求不带浏览器 Origin（脚本发的），跳过；它们靠 Bearer key 认证。
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !isExtPath(req.url)) {
      const origin = req.headers.origin;
      if (origin) {
        if (!originAllowed(origin, req.headers.host, port)) {
          reply.code(403).send({ error: 'CSRF', message: `Origin 不同源：${origin}` });
          return;
        }
      }
    }

    // ---------- ④ 令牌换成 cookie：`<img src>` / `<a download>` 带不上自定义头
    //   远程激活时不读查询串令牌；远程 Host 下发的 cookie 追加 Secure（本地 HTTP 不加）。
    if ((lanActive() || strictLoopback() || remoteActive()) && !cookieMatches(headerString(req.headers['cookie']), activeTokenOf())) {
      const { token } = tokenFromRequest({ headers: req.headers, url: req.url }, !remoteActive());
      if (token && tokensEqual(token, activeTokenOf())) {
        const secure = isRemoteHostHeader(req.headers.host) ? '; Secure' : '';
        reply.header('Set-Cookie', `${COOKIE_NAME}=${tokenCookieValue(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}`);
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
