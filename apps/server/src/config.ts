// 路径与配置：数据目录、configHome、端口。
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

function thisDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

/** 应用根目录：开发时是仓库根（apps/server/src → ../../..），打包后是 dist/ 的上一级 */
export function appRoot(): string {
  const here = thisDir();
  // ★ 打包后入口是 <root>/dist/server.js，thisDir() 就是 <root>/dist 本身（没有尾部分隔符），
  //   所以必须按 basename 判断，不能靠 includes('\dist\')
  if (path.basename(here) === 'dist') return path.resolve(here, '..');
  if (here.split(path.sep).includes('dist')) return path.resolve(here, '../..');
  return path.resolve(here, '../../..');
}

/**
 * 配置目录（目前只放 `master.key`）。
 *
 * ★ v0.16：便携包用 `PODCHAT_KEY_IN_DATA=1` 把钥匙也放进包里（`data/.keys/`）。
 *   默认**不开**：数据跟包走、钥匙不跟，是「整包拷到别的机器还能用」和「整包发给别人不会连钥匙一起发」之间
 *   唯一能同时成立的组合 —— 口令模式下 KEK 只在内存，什么都不落盘。
 *
 *   ★ 开了这个开关之后，跨机器确实能自动解锁，但**整个文件夹就等于保险箱连着钥匙**。
 *     README 和启动器都会把这句话写在脸上。
 */
export function configHome(): string {
  if (process.env.PODCHAT_KEY_IN_DATA === '1') return path.join(dataDir(), '.keys');
  if (isWin) return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'podchat');
  if (isMac) return path.join(os.homedir(), 'Library', 'Application Support', 'podchat');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'podchat');
}

/**
 * 数据目录。
 *
 * ★ v0.16：`DATA_DIR` 如果是**相对路径**，按「程序根」解析，不按当前工作目录。
 *   以前 `path.resolve(process.env.DATA_DIR || ...)` 会用 cwd ——
 *   便携包里用户从「桌面」双击或者从别的目录 `cd` 过来，数据就落到别处去了，
 *   而且**看起来一切正常**（建库成功、只是不在包旁边）。
 *   启动器会显式传绝对路径；这里兜住「有人直接 `node dist/server.js` 且给了相对路径」。
 */
export function dataDir(): string {
  const raw = process.env.DATA_DIR;
  if (!raw) return path.join(appRoot(), 'data');
  return path.isAbsolute(raw) ? raw : path.resolve(appRoot(), raw);
}

/**
 * v0.14：agent 文件能力的目录。
 *
 * ★ 布局刻意让「agent 可写区」和「审计区」不同父目录（DESIGN v0.14 §3 / §11）：
 *   `files\agents\<id>\` 是它的草稿纸，`files\shared\` 是用户公开的只读区，
 *   `audit\` 在 `files\` **外面** —— 这样「agent 读不到审计」靠结构成立，不靠命名不撞。
 */
export function ensureDirs(): {
  data: string;
  blobs: string;
  /** v1.21.0：流式视频上传临时落盘目录（.part 文件；启动/顺手清理超过 1h 的孤儿） */
  blobsTmp: string;
  avatars: string;
  exports: string;
  backups: string;
  files: string;
  filesAgents: string;
  filesShared: string;
  filesTrash: string;
  audit: string;
  /** v0.17.2：pdf 抽取文本的缓存（只在 data 下面，跟着库走） */
  pdfCache: string;
} {
  const data = dataDir();
  const dirs = {
    data,
    blobs: path.join(data, 'blobs'),
    blobsTmp: path.join(data, 'blobs', '.tmp'),
    avatars: path.join(data, 'avatars'),
    exports: path.join(data, 'exports'),
    backups: path.join(data, 'backups'),
    files: path.join(data, 'files'),
    filesAgents: path.join(data, 'files', 'agents'),
    filesShared: path.join(data, 'files', 'shared'),
    filesTrash: path.join(data, '.trash'),
    audit: path.join(data, 'audit'),
    pdfCache: path.join(data, 'pdfcache'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  // ★ v1.21.0：顺手清扫 blobs/.tmp 下超过 1 小时未完成的孤儿 .part 文件（安全 try/catch，零报错）
  try {
    const cutoff = Date.now() - 3600_000;
    for (const name of fs.readdirSync(dirs.blobsTmp)) {
      if (!name.endsWith('.part')) continue;
      const p = path.join(dirs.blobsTmp, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(p);
      } catch {
        // 忽略并发删除或句柄占用
      }
    }
  } catch {
    // 目录不可读时忽略，绝不阻断启动
  }
  return dirs;
}

export const DEFAULT_PORT = Number(process.env.PORT || 2333);
/**
 * 默认监听地址。
 * ★ v0.10 起真正的绑定地址在 main.ts 里按「局域网模式」现算：
 *   普通模式仍是 127.0.0.1，开了局域网才 0.0.0.0。
 *   这里保留常量只是给「没走启动流程的代码」一个安全默认值（永远回环）。
 */
export const HOST = process.env.HOST || '127.0.0.1';
export const IS_PROD = process.env.NODE_ENV === 'production';
