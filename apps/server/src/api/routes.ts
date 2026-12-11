//
// Created by Zhili
// Executive Produced by June
//
// 路由总装：按域分文件（api/routes/*.ts），这里只做编排。
// ★ 2026-12-11 v1.9.2：原 3524 行单文件拆成「1 编排 + 1 共享 + 11 域文件」。
// ★ 注册顺序按各域在原文里的首次出现顺序（域内顺序与原文一致），`/*` 静态兜底最后。
//   Fastify 的 find-my-way 让静态节点优先于参数节点，跨域先后不影响匹配
//   （accept-route-split 守这条：路由集合逐条一致 + 域内顺序一致）。

import type { FastifyInstance } from 'fastify';
import { registerExtRoutes } from './ext.js';
import type { ServerDeps } from './routes/shared.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerStickersRoutes } from './routes/stickers.js';
import { registerAgentsRoutes } from './routes/agents.js';
import { registerProvidersRoutes } from './routes/providers.js';
import { registerChatsRoutes } from './routes/chats.js';
import { registerCostRoutes } from './routes/cost.js';
import { registerVisionRoutes } from './routes/vision.js';
import { registerFilesRoutes } from './routes/files.js';
import { registerMiscRoutes } from './routes/misc.js';
import { registerLanRoutes } from './routes/lan.js';
import { registerStaticRoutes } from './routes/static.js';

export type { ServerDeps } from './routes/shared.js';

export function registerRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // ★ v0.20：外部 agent 通道（数据面 /api/ext/* + 管理面 /api/external/*）
  registerExtRoutes(app, { version: deps.version });
  registerSystemRoutes(app, deps);
  registerStickersRoutes(app, deps);
  registerAgentsRoutes(app, deps);
  registerProvidersRoutes(app, deps);
  registerChatsRoutes(app, deps);
  registerCostRoutes(app, deps);
  registerVisionRoutes(app, deps);
  registerFilesRoutes(app, deps);
  registerMiscRoutes(app, deps);
  registerLanRoutes(app, deps);
  registerStaticRoutes(app, deps);
}
