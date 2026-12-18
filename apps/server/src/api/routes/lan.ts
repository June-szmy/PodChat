//
// Created by Zhili
// Executive Produced by June
//
// 局域网 + 远程访问面：开关、令牌、地址（v1.12.0-remote.1 加远程访问）
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。
// ★ 2026-12-18 v1.12.0-remote.1：加 GET/PUT /api/remote；/api/lan/auth 走共享验证与 remote 桶；轮换令牌关全部 WS。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
import { needsToken, tokenCookieHeader, verifyBodyToken } from '../../api/access.js';
import { dropAllWs } from '../../api/ws.js';
import { activeBindingOf, activeTokenOf, lanActive, lanUrls, localIPv4, readLanConfig, rotateLanToken, setLanEnabled } from '../../core/lan.js';
import { getRemoteStatus, isRemoteHostHeader, remoteActive, RemoteAccessInputError, updateRemoteAccess } from '../../core/remote.js';

export function registerLanRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const remoteDto = () => {
    const s = getRemoteStatus();
    return { ...s, link: s.active ? `${s.origin}/#token=${activeTokenOf()}` : null };
  };

  app.get('/api/lan/required', async () => ({ required: needsToken('/api/health'), binding: activeBindingOf(), remote: remoteActive() }));


  /** 用令牌换 cookie（`<img src>` / `<a download>` 带不上自定义请求头，只能靠它） */
  app.post<{ Body: { token?: string } }>('/api/lan/auth', async (req, reply) => {
    const given = String(req.body?.token ?? '').trim();
    // 非远程：与旧行为一致（不计失败、不封禁）；远程激活：计入 remote 桶，封禁期有效令牌仍放行。
    const verdict = verifyBodyToken(given, remoteActive());
    if (!verdict.ok) {
      if (verdict.status === 429) {
        const sec = verdict.retryAfterSec ?? 300;
        reply.code(429).header('Retry-After', String(sec));
        return { error: 'LAN_RATE_LIMITED', message: `令牌连续错误，已临时封禁 ${sec} 秒`, retryAfterSec: sec };
      }
      reply.code(401);
      return { ok: false, reason: '访问令牌不对' };
    }
    const secure = isRemoteHostHeader(req.headers.host);
    reply.header('Set-Cookie', tokenCookieHeader(given, secure));
    return { ok: true };
  });


  app.get('/api/lan', async () => {
    const cfg = readLanConfig();
    const binding = activeBindingOf();
    const port = deps.port;
    return {
      /** 库里的期望值（下次启动生效） */
      enabled: cfg.enabled,
      /** 本进程实际绑的（现在就生效） */
      binding,
      /** 改了开关但还没重启 —— 设置页要能把这句话说出来 */
      needsRestart: cfg.enabled !== (binding === 'lan'),
      token: cfg.token,
      urls: lanUrls(port, cfg.token),
      addresses: localIPv4(),
      port,
      /** 局域网或远程模式下 /api/__mock__/* 是关的（测试口不外放） */
      mockDisabled: lanActive() || remoteActive(),
    };
  });


  app.put<{ Body: { enabled?: boolean; rotate?: boolean } }>('/api/lan', async (req) => {
    const b = req.body ?? {};
    if (typeof b.enabled === 'boolean') setLanEnabled(b.enabled);
    if (b.rotate === true) {
      rotateLanToken();
      // v1.12.0-remote.1：换令牌同时关闭全部已握手 WS，旧连接不再继续收广播；客户端按既有退避重连。
      dropAllWs();
    }
    const cfg = readLanConfig();
    const binding = activeBindingOf();
    const port = deps.port;
    return {
      ok: true,
      enabled: cfg.enabled,
      binding,
      needsRestart: cfg.enabled !== (binding === 'lan'),
      token: cfg.token,
      urls: lanUrls(port, cfg.token),
    };
  });

  app.get('/api/remote', async () => remoteDto());

  app.put<{ Body: { enabled?: unknown; origin?: unknown } }>('/api/remote', async (req, reply) => {
    try {
      const input = req.body && typeof req.body === 'object' ? req.body : {};
      const r = updateRemoteAccess(input);
      if (r.changed) dropAllWs();
      return remoteDto();
    } catch (e) {
      if (e instanceof RemoteAccessInputError) {
        reply.code(400);
        return { error: e.code, message: e.message };
      }
      throw e;
    }
  });

  // ------------------------------------------------------------ mock 编排（仅测试用）
  /**
   * ★ 只影响 p_mock 这个 provider 的下一次调用。
   *
   *   以前这里写着「服务只绑 127.0.0.1，别把这个口暴露出去」——
   *   那是一句**约定**，不是一道**闸**。开了局域网模式之后约定就不成立了：
   *   谁在同一个 Wi-Fi 里都能往队列里塞脚本、或者把别人的脚本清掉。
   *   所以现在局域网模式直接 404（连「这里有个测试口」都不告诉他）。
   */
}
