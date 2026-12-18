// 备份：VACUUM INTO（零依赖，不锁主库长时间）
// ★ 备份默认剥离密钥密文（DESIGN §11.2）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDirs } from '../config.js';
import { getDb } from '../db/index.js';

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** 一键备份：先 VACUUM INTO 出完整库，再剥离 provider 密钥列 */
export function backupDb(): string {
  const dirs = ensureDirs();
  const target = path.join(dirs.backups, `app-${stamp()}.db`);
  const db = getDb();
  if (fs.existsSync(target)) fs.rmSync(target);
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);

  // 用一个临时连接剥离密钥（不动主库）
  const tmp = new DatabaseSync(target);
  try {
    tmp.exec('UPDATE providers SET api_key_enc = NULL, key_dek_enc = NULL');
    tmp.exec("DELETE FROM settings WHERE key LIKE 'crypto.sentinel%'");
    // ★ R3b：备份副本不留代理凭据密文（.auth / .dek 两行整行删掉）
    tmp.exec("DELETE FROM settings WHERE key LIKE 'outbound.proxy.auth.%'");
  } finally {
    tmp.close();
  }
  return target;
}
