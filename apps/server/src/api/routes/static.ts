//
// Created by Zhili
// Executive Produced by June
//
// 静态产物：dist/web 的兜底服务
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
import { distWeb, webFiles, contentType } from './shared.js';
import fs from 'node:fs';
import path from 'node:path';

export function registerStaticRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/*', async (req, reply) => {
    const rawUrl = req.url.split('?')[0] ?? '/';
    if (rawUrl.startsWith('/api/')) {
      reply.code(404);
      return { error: 'not found' };
    }
    let url = rawUrl;
    try {
      url = decodeURIComponent(rawUrl);
    } catch {
      reply.code(404);
      return { error: 'not found' };
    }
    const escapeAttempt = url.includes('\0') || url.includes('\\') || url.split('/').some((s) => s === '..');
    if (!escapeAttempt) {
      const rel = url === '/' ? 'index.html' : url.slice(1);
      if (webFiles().has(rel)) {
        const abs = path.join(distWeb, rel);
        // 第二道：产物文件本身也可能被符号链接指到外面
        let realRel = rel;
        try {
          realRel = path.relative(distWeb, fs.realpathSync(abs));
        } catch {
          realRel = rel;
        }
        if (!realRel.startsWith('..') && !path.isAbsolute(realRel)) {
          reply.header('Content-Type', contentType(path.extname(abs)));
          /**
           * ★★ v0.22.4：缓存头（六月「确定重启了吗？还是原来那样」的半个原因）。
           *
           *   以前这里一个缓存头都不发 —— 浏览器会按 Last-Modified 做**启发式缓存**：
           *   `index.html` 被缓存住，就会一直引用旧 hash 的 JS/CSS，怎么重启都没用。
           *
           *   · `/assets/xxx-<hash>.js|css`：内容哈希命名，永久缓存；
           *   · 其余（尤其 index.html）：**必须回源**。
           */
          reply.header('Cache-Control', rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate');
          return fs.createReadStream(abs);
        }
      }
    } else {
      reply.code(404);
      return { error: 'not found' };
    }
    const indexFile = path.join(distWeb, 'index.html');
    if (fs.existsSync(indexFile)) {
      reply.header('Content-Type', 'text/html; charset=utf-8');
      // ★ v0.22.4：深链回退的 HTML 也不许缓存（否则旧 HTML 引旧 hash 的产物）
      reply.header('Cache-Control', 'no-store, must-revalidate');
      return fs.createReadStream(indexFile);
    }
    reply.header('Content-Type', 'text/html; charset=utf-8');
    return `<!doctype html><meta charset="utf-8"><title>PodChat</title><h1>PodChat 服务已启动</h1>
      <p>前端产物未找到（${distWeb}）。开发时请用 <code>pnpm dev</code>；或先 <code>pnpm build</code>。</p>`;
  });
}
