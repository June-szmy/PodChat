// 额外只读区（v0.14.6）：用户在设置里挂一个本机目录，agent 只能读。
//
// ★ 为什么单独一个模块、而不是塞进 `config.ts`：
//   这里的配置是**用户运行时改的**（settings 表），不是启动时定死的目录；
//   而且 agents 的虚拟根要按它动态算 —— 它属于「文件沙箱」的一部分，不是进程配置。
//
// ★ 为什么本文件不 import `files.ts`：
//   `files.ts` 要反向 import 这里的查表函数（解析 `extra/<别名>/...`）。
//   互相 import 在 ESM 里能跑，但会把「谁是沙盒的唯一入口」这件事搞糊涂。
//   所以这里只做：配置读写 + 别名净化 + 路径校验（不碰虚拟路径的段解析）。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from '../config.js';
import { getSetting, setSetting } from './repo.js';

export interface ExtraRoot {
  /** 显示名，也是虚拟路径里的那段：`extra/<别名>/...` */
  alias: string;
  /** 绝对路径（存 realpath，配置时就定死，防符号链接搬家） */
  path: string;
}

/** 最多挂几个 —— 每个都要扫索引，多了启动会慢，也没必要 */
export const EXTRA_MAX = 10;
export const EXTRA_ALIAS_MAX = 40;

const KEY = 'files.extra_roots';

function isInside(child: string, parent: string): boolean {
  const c = child.toLowerCase();
  const p = parent.toLowerCase();
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** 读配置：坏数据一律当空，绝不因为一个设置把启动弄挂 */
export function readExtraRoots(): ExtraRoot[] {
  const row = getSetting(KEY);
  if (!row?.plain) return [];
  try {
    const parsed = JSON.parse(row.plain) as { roots?: unknown } | unknown[];
    const arr = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { roots?: unknown }).roots) ? ((parsed as { roots: unknown[] }).roots) : [];
    const out: ExtraRoot[] = [];
    for (const item of arr) {
      const e = item as { alias?: unknown; path?: unknown };
      const alias = typeof e.alias === 'string' ? e.alias.trim() : '';
      const p = typeof e.path === 'string' ? e.path.trim() : '';
      if (!alias || !p) continue;
      if (out.some((x) => x.alias.toLowerCase() === alias.toLowerCase())) continue;
      out.push({ alias, path: p });
      if (out.length >= EXTRA_MAX) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function writeExtraRoots(roots: ExtraRoot[]): ExtraRoot[] {
  const clean = roots.slice(0, EXTRA_MAX).map((r) => ({ alias: r.alias, path: r.path }));
  setSetting(KEY, { plain: JSON.stringify({ roots: clean }) });
  return clean;
}

/** 按别名查（大小写不敏感）——解析 `extra/<别名>` 时用 */
export function findExtraRoot(alias: string): ExtraRoot | undefined {
  const key = String(alias ?? '').trim().toLowerCase();
  if (!key) return undefined;
  return readExtraRoots().find((r) => r.alias.toLowerCase() === key);
}

/**
 * 净化别名。
 * ★ 它同时是**虚拟路径的一段**和**设置页上的名字**，所以别放路径分隔符、冒号、引号这类。
 *   中文保留（用户会写「参考资料」这种）。
 */
export function sanitizeAlias(raw: string): string {
  let s = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (!s) return '';
  const cps = [...s];
  if (cps.length > EXTRA_ALIAS_MAX) s = cps.slice(0, EXTRA_ALIAS_MAX).join('');
  // Windows 保留设备名（CON / PRN / …）加前缀，免得落成怪东西
  const base = s.split('.')[0]!.toLowerCase();
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(base)) s = `_${s}`;
  return s;
}

/**
 * 校验用户给的目录路径。
 * ★ 拒绝三类：相对路径、不是目录、以及**和 PodChat 自己数据目录互相包含**的路径 ——
 *   最后一类不是为了安全（用户本来就有全盘权限），是为了不把 `app.db` / `blobs/`
 *   暴露成一堆「文件」，那会让 agent 的 list_dir 变成乱码现场。
 */
export function validateExtraPath(raw: string): { ok: true; path: string } | { ok: false; error: string } {
  const s = String(raw ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!s) return { ok: false, error: '路径不能为空' };
  if (!(/^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s))) {
    return { ok: false, error: `要绝对路径（比如 D:\\资料），收到的是「${s}」` };
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(s);
  } catch {
    return { ok: false, error: `这个路径不存在：${s}` };
  }
  if (!st.isDirectory()) return { ok: false, error: `这是文件，不是目录：${s}` };
  let real: string;
  try {
    real = fs.realpathSync.native(s);
  } catch {
    return { ok: false, error: `解析不了这个路径：${s}` };
  }
  const data = dataDir();
  if (isInside(real, data)) return { ok: false, error: '不能挂 PodChat 自己的数据目录（app.db / blobs 都在里面）' };
  if (isInside(data, real)) return { ok: false, error: '这个目录包含了 PodChat 的数据目录，换一个更具体的子目录' };
  return { ok: true, path: real };
}
