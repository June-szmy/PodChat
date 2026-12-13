//
// Created by Zhili
// Executive Produced by June
//
// 杂项：反思开关、摘要开关、记忆浏览、审计尾
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
import { distWeb } from './shared.js';
import path from 'node:path';
import { queryAudit, parseAuditTs, isValidAuditChannel, type AuditChannel } from '../../core/audit.js';

export function registerMiscRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get<{
    Querystring: {
      channel?: string;
      agent?: string;
      op?: string;
      since?: string;
      before?: string;
      limit?: string;
      offset?: string;
      /** 锚点三段：`?anchor=start-end-hash`（见 core/audit.ts 的 AuditAnchor） */
      anchor?: string;
    };
  }>('/api/audit', async (req, reply) => {
    let channel: AuditChannel = 'files';
    if (req.query.channel !== undefined && req.query.channel !== '') {
      if (!isValidAuditChannel(req.query.channel)) {
        reply.code(400);
        return { ok: false, error: 'INVALID_AUDIT_CHANNEL', message: `不支持的审计通道：${req.query.channel}` };
      }
      channel = req.query.channel;
    }
    /**
     * ★ v0.21.9：锚点从查询串解析成 `{startBytes, endBytes, headHash}`。
     *   格式 `"<startBytes>-<endBytes>-<headHash>"`。解析不出来就当没传（退回第 1 页），
     *   **不能报错** —— 锚点是我们自己发出去的，客户端传个坏的不该 500。
     */
    let anchor: { startBytes: number; endBytes: number; headHash: string } | undefined;
    if (req.query.anchor) {
      const m = /^(\d+)-(\d+)-([0-9a-f]{6,64})$/.exec(req.query.anchor);
      if (m) anchor = { startBytes: Number(m[1]), endBytes: Number(m[2]), headHash: m[3]! };
    }
    return queryAudit({
      channel,
      agent: req.query.agent,
      op: req.query.op,
      since: parseAuditTs(req.query.since),
      before: parseAuditTs(req.query.before),
      offset: Number(req.query.offset ?? 0),
      limit: Number(req.query.limit ?? 100),
      ...(anchor ? { anchor } : {}),
    });
  });


  app.delete<{ Params: { id: string } }>('/api/memories/:id', async (req) => {
    const { forgetMemory } = await import('../../core/memory.js');
    return forgetMemory(req.params.id, 'UI 删除');
  });

  app.get('/api/reflect-enabled', async () => {
    const { reflectEnabledInfo } = await import('../../core/reflect.js');
    return reflectEnabledInfo();
  });


  app.put<{ Body: { enabled?: unknown } }>('/api/reflect-enabled', async (req) => {
    const { writeReflectEnabled } = await import('../../core/reflect.js');
    const want = req.body?.enabled;
    if (typeof want !== 'boolean') {
      return { ok: false, error: 'enabled 必须是布尔' };
    }
    const r = writeReflectEnabled(want);
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'chats_changed' });
    return { ok: true, ...r };
  });

  app.get('/api/summary/auto', async () => {
    const { readSummaryAuto } = await import('../../core/summaryswitch.js');
    return { enabled: readSummaryAuto() };
  });


  app.put<{ Body: { enabled?: boolean } }>('/api/summary/auto', async (req) => {
    const { writeSummaryAuto } = await import('../../core/summaryswitch.js');
    return { enabled: writeSummaryAuto(req.body?.enabled !== false) };
  });

  // ------------------------------------------------------------ 静态资源兜底（SPA）
  /**
   * ★★★ v0.21.18：**静态白名单**，不再拿 `req.url` 拼盘路径读盘。
   *
   *   漏子（2026-11-28 评审 P1-1，我实测复现过）：原来是
   *     `path.join(distWeb, url.slice(1))` + `existsSync/isFile` 就发文件，
   *   而 Node 的 HTTP parser 原样保留 `..`（`curl --path-as-is` 就能发），
   *   `path.join` 一归一化就逃出 `dist/web`：
   *     `GET /../../package.json` → 200 原文；
   *     `GET /../../data/app.db` → 200 + 74MB 整库。
   *   更要命的是 `authRequiredFor()` 只对 `/api/` 前缀要令牌（「静态壳子放行」），
   *   这条路走的正是非 `/api/` —— 局域网模式下同网段任意设备**免令牌**能读整库。
   *
   *   现在的做法：
   *     ① 首次请求把 `dist/web` 递归枚举成 `Set<相对路径>`（进程内缓存，重建产物要重启）；
   *     ② 只放行**精确命中** Set 的路径，压根不拿 url 去拼路径；
   *     ③ `..` / `\` / `\0`（decode 之后）一律 404 —— `%5c` 在 Windows 会被 `path.resolve` 当分隔符；
   *     ④ 其余非 `/api/` 的 GET 回 `index.html`（前端深链 `/chat/xxx` 刷新要靠这条）；
   *     ⑤ 命中之后再走一次 realpath 断言（防符号链接把产物指到外面），当第二道网。
   *
   *   为什么不换 `@fastify/static`：本仓没有这个依赖，为一条 20 行的白名单加一个生产依赖
   *   不划算；白名单 + 断言已经把这面收死，断言留着防以后有人加路由。
   */
}
