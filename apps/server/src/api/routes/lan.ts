//
// Created by Zhili
// Executive Produced by June
//
// 局域网面：开关、令牌、地址
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
import { mockDisabled } from './shared.js';
import { activeBindingOf, COOKIE_NAME, lanActive, lanUrls, localIPv4, readLanConfig, rotateLanToken, setLanEnabled, tokenCookieValue } from '../../core/lan.js';

export function registerLanRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/lan/required', async () => ({ required: lanActive() || process.env.PODCHAT_LAN_STRICT_LOOPBACK === '1', binding: activeBindingOf() }));


  /** 用令牌换 cookie（`<img src>` / `<a download>` 带不上自定义请求头，只能靠它） */
  app.post<{ Body: { token?: string } }>('/api/lan/auth', async (req, reply) => {
    const cfg = readLanConfig();
    const given = String(req.body?.token ?? '').trim();
    if (!given || given.length !== cfg.token.length || given !== cfg.token) {
      reply.code(401);
      return { ok: false, reason: '访问令牌不对' };
    }
    reply.header('Set-Cookie', `${COOKIE_NAME}=${tokenCookieValue(given)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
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
      /** 局域网模式下 /api/__mock__/* 是关的（测试口不外放） */
      mockDisabled: lanActive(),
    };
  });


  app.put<{ Body: { enabled?: boolean; rotate?: boolean } }>('/api/lan', async (req) => {
    const b = req.body ?? {};
    if (typeof b.enabled === 'boolean') setLanEnabled(b.enabled);
    if (b.rotate === true) rotateLanToken();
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
