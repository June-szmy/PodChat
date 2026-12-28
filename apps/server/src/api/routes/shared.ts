//
// Created by Zhili
// Executive Produced by June
//
// 共享：ServerDeps、预览限流、错误码、原始 body、序列化、静态产物表
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 抽出（只搬未改）。

import type { FastifyReply } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, ensureDirs, appRoot } from '../../config.js';
import { toAgentDto, toChatDto as dtoToChatDto, toMessageDto, toMessageDtoForWire } from '../../core/dto.js';
import { activeBindingOf, COOKIE_NAME, lanActive, lanUrls, localIPv4, readLanConfig, rotateLanToken, setLanEnabled, tokenCookieValue } from '../../core/lan.js';
import { isFileError, listDirOp, usageOf, SELF_QUOTA_BYTES, SELF_QUOTA_FILES } from '../../core/files.js';
import { readExtraRoots } from '../../core/extrapaths.js';
import type { Agent, Chat, ChatRules, Message } from '../../core/types.js';

export interface ServerDeps {
  version: string;
  startedAt: number;
  /** ★ v1.8.1（F3）：`/api/lan` 下发的地址必须用**实际监听端口**（2333 被占时 main 会顺延） */
  port: number;
  /**
   * ★★ v1.9.3（C10）：这一轮进程实例的随机标识（启动时生成一次，写进 `.runtime.json`，也出现在 `/api/health`）。
   *
   *   为什么要它：**同端口双实例能并存**（实测：A 绑 `0.0.0.0:2333`、B 绑 `127.0.0.1:2333`
   *   两边都 bind 成功，而请求只会打到 A）。那时 `.runtime.json` 被后起的 B 覆盖，
   *   客户端拿「文件里的 pid + 端口上有应答」判单实例就会判错 —— 有 pid 和 instanceId 才能说清
   *   「端口上应答的是哪一个」。
   */
  instanceId: string;
  /** ★ v1.19.0：优雅停机令牌（32B 随机 hex，仅存内存与 .runtime.json，绝不通过 GET 暴露） */
  shutdownToken?: string;
  /** ★ v1.19.0：触发服务端单飞优雅停机 */
  requestShutdown?: (reason: string) => void;
  /** ★ v1.19.0：查询当前是否已进入停机排空阶段 */
  isShuttingDown?: () => boolean;
}

/**
 * 预览限流：30 次 / 10 秒。
 * ★ 被拦时**打一行进程日志**（不进审计）：脚本拖 self 时事后能查，平时不写。
 * ★ 进程内计数：单机应用够用；多进程不在保护范围（单实例由启动器保证）。
 */
export const previewHits: number[] = [];
export function previewRateLimited(ip: string): boolean {
  const now = Date.now();
  while (previewHits.length && now - previewHits[0]! > 10_000) previewHits.shift();
  if (previewHits.length >= 30) {
    console.log(`[preview] rate limited ip=${ip} hits=${previewHits.length} at=${new Date(now).toISOString()}`);
    return true;
  }
  previewHits.push(now);
  return false;
}

/** 抽屉里不该出现的内部名字（回收站 / 原子写中间文件 / 隐藏项） */
export function isInternalName(name: string): boolean {
  return name === '.trash' || name === '.tmp' || name.startsWith('.');
}

/**
 * FileError → HTTP 状态码。
 * ★ 别一律 400：客户端要靠 413 / 415 区分「太大」和「类型不对」，
 *   而「文件不存在」得是 404 —— 用 400 会让人以为请求写错了。
 */
export function fileErrStatus(code: string): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'too_large':
    case 'file_too_big':
      return 413;
    case 'binary':
      return 415;
    case 'shared_readonly':
    case 'extra_readonly':
    // v0.15.0：别人的发布目录 / 大小写变体冲突 / 删别人的文件 —— 都是「不许」，403
    case 'publish_forbidden':
    case 'publish_dir_conflict':
    case 'publish_not_owned':
      return 403;
    // v0.15.0：发布区配额（和 413「单个太大」区分开）
    case 'publish_quota':
      return 409;
    default:
      return 400;
  }
}

/**
 * 原始 body → Buffer。
 *
 * ★★ v0.14.1 修的两个 bug 都在这里（v0.14.5 抽成函数，上传 / 共享区共用一份）：
 *
 *   ① `text/plain` 传上来的 body 是**已解码的字符串**，以前用 `Buffer.from(raw,'binary')`
 *      回字节 —— latin1 会把每个非 ASCII 字符截成一个字节，上传一份中文 txt 回来变成乱码
 *      （实测「hello 世界」12 字节 → 8 字节）。这里必须按 utf8 回字节。
 *   ② `application/json` 的 body 已经被全局 JSON 解析器解析成对象了，
 *      以前这里当空 body 处理 → 400「空内容」。现在重新序列化回字节。
 *      代价是格式化丢了（缩进/顺序保持不了），但内容不丢 —— 比传不上来强。
 */
export function rawBodyToBuffer(raw: unknown): Buffer {
  return Buffer.isBuffer(raw)
    ? raw
    : typeof raw === 'string'
      ? Buffer.from(raw, 'utf8')
      : raw && typeof raw === 'object'
        ? Buffer.from(JSON.stringify(raw), 'utf8')
        : Buffer.alloc(0);
}

export const extraList = async (): Promise<{ roots: { alias: string; path: string; exists: boolean }[] }> => {
  const { readExtraRoots } = await import('../../core/extrapaths.js');
  const roots = readExtraRoots().map((r) => {
    let exists = false;
    try {
      exists = fs.statSync(r.path).isDirectory();
    } catch {
      exists = false;
    }
    return { alias: r.alias, path: r.path, exists };
  });
  return { roots };
};
export const mockDisabled = (reply: FastifyReply): boolean => {
  if (!lanActive()) return false;
  reply.code(404).send({ error: 'not found' });
  return true;
};
export const LOCAL_ONLY_MSG = '这个按钮只在跑 PodChat 那台电脑上有效（远程打开会开在那台机器上）';
/**
 * ★ v1.8.1（F4）：补齐会被系统「默认打开即执行」的后缀。
 *   `.js/.jse` → WScript，`.wsf/.wsh` → Windows Script Host，`.vbe` → VBScript，
 *   `.url` → ShellExecute，`.msc/.cpl` → 控制台/控制面板，`.jar` → JVM，`.chm` → HH。
 */
export const HIGH_RISK_EXT = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.scr', '.msi', '.reg', '.lnk', '.com', '.pif',
  '.hta', '.url', '.msc', '.cpl', '.jar', '.chm',
]);
export function localOnlyReason(req: { ip?: string; headers: Record<string, unknown> }): string | null {
  const ip = String(req.ip ?? '');
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!loopback) return LOCAL_ONLY_MSG;
  const h = req.headers ?? {};
  if (h['x-forwarded-for'] || h['x-real-ip'] || h['forwarded'] || h['cf-connecting-ip']) {
    return '检测到反向代理，本机专属操作一律拒绝（没法确认请求真的来自这台机器）';
  }
  return null;
}
/** 把虚拟路径解析成真实绝对路径；额外只读区/共享区由 resolvePath 自己校验越界与只读 */
export async function absOfVirtual(rawPath: string, agentRaw?: string): Promise<string | { error: string; code?: string }> {
  const { resolvePath } = await import('../../core/files.js');
  const { isFileError } = await import('../../core/files.js');
  const isSelf = rawPath.startsWith('self/') || rawPath === 'self';
  const agentId = String(agentRaw ?? '').trim() || (isSelf ? '' : 'webui');
  if (isSelf && !agentId) return { error: 'root=self 时要给 agent（不猜归属）' };
  const r = resolvePath(agentId, rawPath, 'read');
  if (isFileError(r)) return { error: r.error, code: r.code };
  return r.abs;
}
/** ★ 不给 shell：文件名里能有 & % 引号，拼字符串就是命令注入（评审小克） */
export async function spawnDetached(cmd: string, args: string[]): Promise<void> {
  const { spawn } = await import('node:child_process');
  await new Promise<void>((resolve) => {
    const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: false, shell: false, detached: true });
    child.on('error', () => resolve());
    child.on('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
export const distWeb = path.resolve(appRoot(), 'dist', 'web');
export let webFileSet: Set<string> | null = null;
export const webFiles = (): Set<string> => {
  if (webFileSet) return webFileSet;
  const out = new Set<string>();
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), childRel);
      else if (e.isFile()) out.add(childRel);
    }
  };
  walk(distWeb, '');
  webFileSet = out;
  return out;
};

export function contentType(ext: string): string {
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

/**
 * ★★ v0.21.12：**这个本地副本必须委托给 `core/dto.ts` 的那一份**。
 *
 *   它以前是 routes.ts 里自己写的一份完整映射 —— 于是给 DTO 加 `pinned` / `muted`
 *   只加在 `core/dto.ts`，REST 这条路（`/api/chats`、`/api/bootstrap`）拿到的还是没有那两个字段。
 *   我第一次冒烟就撞上了：`PUT /flags` 返回 `pinned:true`，但 `/api/chats` 里读不到。
 *
 *   ★ 这就是下面那条注释说过的老毛病（`toMessageDto` 两处各写一份，加字段只加一处）。
 *     现在这里**只做转出**，字段定义只有一处。
 */
export function toChatDto(c: Chat) {
  return dtoToChatDto(c);
}

/**
 * ★ v0.10.1：**删掉了本文件里的重复 `toMessageDto`**，统一用 `core/dto.ts` 的。
 *
 *   为什么：两处各写一份 DTO 映射，加个字段就会只加一处 —— 这次给 v7 加 `pick`
 *   就差点只改了 dto.ts、于是 REST 有而 WS 没有（前端一半能看见「为什么是它回」，
 *   另一半看不见）。设计文档 §12.2 早就写着「REST 与 WS 必须发同一种结构」。
 */

export function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
