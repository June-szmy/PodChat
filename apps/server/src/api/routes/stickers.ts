//
// Created by Zhili
// Executive Produced by June
//
// 表情面：清单、创建、改名、删除、排序、使用计数
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
import {
  LABEL_MAX_BYTES,
  MAX_ALIASES,
  bumpStickerUse,
  createSticker,
  deleteSticker,
  getSticker,
  labelBytes,
  listStickers,
  lookupSticker,
  normalizeKey,
  updateSticker,
  writeStickerOrder,
} from '../../core/stickers.js';
import { suggestStickerLabel } from '../../core/stickersuggest.js';
import { LayoutConflictError, flattenLayout, readLayout, writeLayout } from '../../core/stickergroups.js';
import { bumpStickersVersion, dropWindow as dropStickerWindow } from '../../core/stickerwindow.js';

export function registerStickersRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/stickers', async () => {
    const stickers = listStickers();
    /**
     * ★ v0.23.0：分组 + 顺序。
     *   ★ 读路径**只合成不落库**（老 `stickers.order` 会被合进默认组，但等第一次写才落盘）——
     *     两个标签页同时首读会竞写，评审小克点的。
     */
    const layout = readLayout(stickers.map((s) => s.id));
    return { stickers, limits: { labelBytes: LABEL_MAX_BYTES, aliases: MAX_ALIASES, listLimit: null }, layout };
  });


  app.post<{ Body: { blob?: string; thumb?: string; label?: string; aliases?: string[] | string; scope?: 'global' | 'agent'; ownerId?: string; groupId?: string } }>(
    '/api/stickers',
    async (req, reply) => {
      const b = req.body ?? {};
      const r = createSticker({
        blob: String(b.blob ?? ''),
        thumb: b.thumb ?? null,
        label: String(b.label ?? ''),
        aliases: b.aliases,
        scope: b.scope,
        ownerId: b.ownerId ?? null,
        // ★ v0.23.0：在某个自建组里点的上传就进那个组（不给 → 默认组）
        groupId: typeof b.groupId === 'string' ? b.groupId : null,
      });
      if (!r.ok) {
        reply.code(400);
        return { ok: false, error: r.error };
      }
      /**
       * ★ v0.22：表情库变了要让**所有**客户端重拉映射表 —— 正文里的 `[标签]` 是前端渲染成图的，
       *   另一个标签页拿着旧表就会一直按旧图/旧名字渲。
       *   （同一标签页自己改的路径前端会直接刷新，这里是跨标签页 / 第二个窗口那条。）
       */
      const { broadcast } = await import('../../api/ws.js');
      broadcast({ t: 'stickers_changed' });
      // ★ v0.22.1：新建是宽容模式 —— 不合法别名不会挡整张图，但要把「哪些没存上」说出来
      return { ok: true, sticker: r.sticker, warnings: r.warnings ?? [] };
    },
  );


  app.put<{ Params: { id: string }; Body: { label?: string; aliases?: string[] | string; thumb?: string | null; scope?: 'global' | 'agent'; ownerId?: string | null } }>(
    '/api/stickers/:id',
    async (req, reply) => {
      /**
       * ★ v0.22.1：设置页的「编辑」走**严格别名** —— 有一个不合法就整条 400。
       *   上传新建那条路（POST）仍然宽容：部分保存 + warnings（草稿里顺手打的别名不该挡图）。
       */
      const r = updateSticker(req.params.id, req.body ?? {}, { strictAliases: true });
      if (!r.ok) {
        reply.code(400);
        return { ok: false, error: r.error };
      }
      const { broadcast } = await import('../../api/ws.js');
      broadcast({ t: 'stickers_changed' });
      return { ok: true, sticker: r.sticker, warnings: r.warnings };
    },
  );

  /**
   * ★ v0.22.1：手动排序（六月：「比起置顶，要能调顺序」）。
   *
   *   存 `settings['stickers.order']`，零 DDL。这里只做**归一化**：
   *   去掉不存在的 id、去重，再把库里剩下没提到的 id 按创建顺序补到尾巴 ——
   *   这样客户端只传它看到的顺序也不会漏掉谁。
   *   ★ 重排是一次**显式**的清单变化 → `bumpStickersVersion()`，各群下一轮重算窗口
   *     （跟「用户改表情库」同性质，符合 v0.13.2 那条「不许绑时钟」的规矩）。
   */

  app.put<{ Body: { ids?: unknown } }>('/api/stickers/order', async (req, reply) => {
    const raw = req.body?.ids;
    if (!Array.isArray(raw)) {
      reply.code(400);
      return { ok: false, error: 'ids 必须是数组' };
    }
    const all = listStickers();
    const known = new Set(all.map((s) => s.id));
    const ids: string[] = [];
    for (const x of raw) {
      if (typeof x !== 'string' || !known.has(x) || ids.includes(x)) continue;
      ids.push(x);
    }
    if (ids.length === 0) {
      reply.code(400);
      return { ok: false, error: '没给出一条有效的表情 id' };
    }
    // 没提到的补尾巴（按当前顺序 —— 也就是创建顺序 / 老顺序）
    for (const s of all) if (!ids.includes(s.id)) ids.push(s.id);
    const saved = writeStickerOrder(ids);
    bumpStickersVersion();
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'stickers_changed' });
    return { ok: true, ids: saved };
  });

  /**
   * ★ v0.22.2：「重算清单」—— 让常驻位按**现在的** `uses` 重排一次。
   *
   *   为什么要一个按钮：window 是冻在快照里的（只在 epoch 事件、7 天、首次时重算），
   *   不然每轮现算会让静态段每发一张表情就变一次（v0.13.1 那个坑）。
   *   于是「常驻按使用次数」这个语义默认是**慢半拍**的 —— 这个按钮就是让人手动催一次。
   *   ★ 它是显式的清单变化：`bumpStickersVersion()` → 所有群下一轮重算窗口（会各失效一次缓存，认）。
   */

  app.post('/api/stickers/recalc', async () => {
    const version = bumpStickersVersion();
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'stickers_changed' });
    return { ok: true, version };
  });

  /**
   * ★★ v0.23.0：分组 + 顺序（整文档覆盖 + `rev` 乐观并发）。
   *
   *   为什么不拆成 create/rename/delete/move 一堆接口：布局是**一份小文档**，
   *   整篇覆盖最不容易出现「两条命令之间读到半截状态」。代价是并发写会互相盖 ——
   *   所以带 `rev`：不匹配回 409 并把最新布局一起带回去，客户端重拉重试。
   *
   *   ★ 只有**拍平后的顺序真的变了**才 `bumpStickersVersion()`（所有群下一轮重算窗口）；
   *     只改组名 / 建空组不该让全站的静态段缓存重来。
   *   ★ 但 `stickers_changed` 广播**每次都要发** —— 别的标签页要重拉组名。
   */

  app.put<{ Body: { rev?: number; groups?: unknown } }>('/api/stickers/layout', async (req, reply) => {
    const b = req.body ?? {};
    const allIds = listStickers().map((s) => s.id);
    const before = flattenLayout(readLayout(allIds));
    let next;
    try {
      next = writeLayout({ groups: (Array.isArray(b.groups) ? b.groups : []) as never }, allIds, typeof b.rev === 'number' ? b.rev : undefined);
    } catch (e) {
      if (e instanceof LayoutConflictError) {
        reply.code(409);
        return { ok: false, error: e.message, layout: e.current };
      }
      throw e;
    }
    const after = flattenLayout(next);
    if (JSON.stringify(before) !== JSON.stringify(after)) bumpStickersVersion();
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'stickers_changed' });
    return { ok: true, layout: next };
  });


  app.delete<{ Params: { id: string } }>('/api/stickers/:id', async (req, reply) => {
    if (!deleteSticker(req.params.id)) {
      reply.code(404);
      return { ok: false, error: '表情不存在' };
    }
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'stickers_changed' });
    return { ok: true };
  });


  app.post<{ Params: { id: string } }>('/api/stickers/:id/use', async (req, reply) => {
    const s = getSticker(req.params.id);
    if (!s) {
      reply.code(404);
      return { ok: false, error: '表情不存在' };
    }
    bumpStickerUse(s.id);
    return { ok: true };
  });

  /**
   * 让 VLM 给一张图起个表情名。
   *
   * ★ 它**绝不自动落库** —— 只回一个建议，前端把它填进输入框让用户改。
   *   理由：VLM 会犯两种静默的错（起得太泛、起得太长），
   *   两种都会让 send_sticker 用不起来，而用户不会知道为什么。
   *
   * ★ prompt 跟识图那个**分开**（`STICKER_NAMING_PROMPT`）：
   *   共用 `vision.ts` 的配置项的话，改识图 prompt 会把表情起名带坏。
   */

  app.post<{ Body: { blob?: string } }>('/api/stickers/suggest', async (req, reply) => {
    const blob = String(req.body?.blob ?? '').trim();
    if (!blob) {
      reply.code(400);
      return { error: '缺 blob' };
    }
    const r = await suggestStickerLabel(blob);
    if (!r.ok) {
      reply.code(r.code ?? 400);
      return { error: r.error };
    }
    return { ok: true, label: r.label, raw: r.raw, truncated: r.truncated, bytes: labelBytes(r.label) };
  });

  // ------------------------------------------------------------ 用户资料卡（v0.11）
  /**
   * 查一个标签能不能命中（v0.13.3）。
   *
   * ★ 为什么要有这个端点：命中规则现在有三种结果（hit / ambiguous / miss），
   *   而且是「唯一命中才算」—— 出问题时（「为什么它不发这张」）光看列表看不出来。
   *
   * ★ 它同时给验收用：验收脚本是**独立进程**，直接 import `lookupSticker` 会
   *   查它自己那个空库（不是被测服务的库）。**这类「测试看起来跑了、其实查了错库」
   *   的假绿必须从架构上避免** —— 一切走 HTTP。
   */

  app.get<{ Querystring: { label?: string; agent?: string } }>('/api/stickers/resolve', async (req) => {
    const label = String(req.query.label ?? '');
    const r = lookupSticker(label, req.query.agent || undefined);
    return {
      query: label,
      normalizedKey: normalizeKey(label),
      result: r.kind,
      sticker: r.kind === 'hit' ? { id: r.sticker.id, label: r.sticker.label } : null,
      candidates: r.kind === 'ambiguous' ? r.candidates.map((s) => ({ id: s.id, label: s.label })) : [],
    };
  });

  /**
   * 你是谁：名字 / 头像 / 一段自我介绍。
   *
   * ★ 它跟「口令」「局域网令牌」是三件不同的事，别混：
   *   资料卡 = agent 眼里你是谁（进 prompt）
   *   口令   = provider 密钥解不解得开（加密）
   *   令牌   = 能不能连上这个服务（鉴权）
   */
}
