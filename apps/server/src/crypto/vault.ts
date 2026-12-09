// 锁状态 / 解锁 / 改口令：settings 表里的哨兵与 salt
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { getDb } from '../db/index.js';
import { getSetting, setSetting } from '../core/repo.js';
import {
  checkSentinel,
  deriveKek,
  keyring,
  loadOrCreateMasterKey,
  makeSentinel,
  masterKeyPath,
  newSalt,
  unwrapDek,
  wrapDek,
  type UnlockMode,
} from './envelope.js';

export interface LockState {
  locked: boolean;
  mode: UnlockMode;
  hasPassphrase: boolean;
  salt: string | null;
  scrypt: { N: number; r: number; p: number };
}

const SALT_KEY = 'crypto.salt';
const SENTINEL_KEY = 'crypto.sentinel';
const MODE_KEY = 'crypto.mode';

export function currentMode(): UnlockMode {
  const row = getSetting(MODE_KEY);
  return (row?.plain as UnlockMode) || 'passphrase';
}

export function hasPassphrase(): boolean {
  return !!getSetting(SENTINEL_KEY)?.enc;
}

export function lockState(): LockState {
  const salt = getSetting(SALT_KEY)?.plain ?? null;
  return {
    locked: keyring.locked,
    mode: currentMode(),
    hasPassphrase: hasPassphrase(),
    salt,
    scrypt: { N: 1 << 17, r: 8, p: 1 },
  };
}

/** 设置/首次设置口令：建 salt + 哨兵 */
export function setPassphrase(passphrase: string): void {
  if (!passphrase || passphrase.length < 4) throw new Error('口令至少 4 个字符');
  let salt = getSetting(SALT_KEY)?.plain;
  if (!salt) {
    const buf = newSalt();
    salt = buf.toString('base64');
    setSetting(SALT_KEY, { plain: salt });
  }
  const kek = deriveKek(passphrase, Buffer.from(salt, 'base64'));
  const sentinel = makeSentinel(kek);
  // 存两段：哨兵密文（pack 过的 iv|tag|data）+ 被 KEK 包裹的 DEK
  setSetting(SENTINEL_KEY, { enc: sentinel.cipher });
  setSetting(`${SENTINEL_KEY}.dek`, { enc: sentinel.wrappedDek });
  keyring.setKek(kek);
  keyring.setMode('passphrase');
  setSetting(MODE_KEY, { plain: 'passphrase' });
}

/** 口令解锁：用哨兵验，不要拿 GCM 解密报错当判据 */
export function unlockWithPassphrase(passphrase: string): { ok: boolean; reason?: string } {
  const salt = getSetting(SALT_KEY)?.plain;
  const enc = getSetting(SENTINEL_KEY)?.enc;
  const dek = getSetting(`${SENTINEL_KEY}.dek`)?.enc;
  if (!salt || !enc || !dek) {
    // 没设过口令：视为首次设置
    setPassphrase(passphrase);
    return { ok: true };
  }
  const kek = deriveKek(passphrase, Buffer.from(salt, 'base64'));
  if (!checkSentinel(kek, enc, dek)) return { ok: false, reason: '口令不对' };
  keyring.setKek(kek);
  keyring.setMode('passphrase');
  return { ok: true };
}

/**
 * 改口令：★ 必须把所有 provider 的 DEK 用新 KEK 重新包裹（DESIGN §11.2）。
 * 只重包裹 DEK，密文本身不动——这就是信封加密的意义。
 * 如果只换哨兵不重包裹，旧 DEK 就永远解不开了，所有 key 静默失效。
 */
export function changePassphrase(oldPassphrase: string, newPassphrase: string): { ok: boolean; reason?: string; rewrapped?: number } {
  if (!newPassphrase || newPassphrase.length < 4) return { ok: false, reason: '新口令至少 4 个字符' };

  const salt = getSetting(SALT_KEY)?.plain;
  const enc = getSetting(SENTINEL_KEY)?.enc;
  const sentinelDek = getSetting(`${SENTINEL_KEY}.dek`)?.enc;
  if (!salt || !enc || !sentinelDek) return { ok: false, reason: '还没有设置过口令' };

  /**
   * ★★ v1.8.1（F6）：scrypt 必须在 BEGIN 之前算完 —— 别持写锁跑 128 MB。
   *   下面整个 rewrap + 哨兵写入 + 回读校验包在一个事务里；任何一步失败都 ROLLBACK，
   *   不会留下「部分 provider 的 DEK 已换、哨兵还是旧的」这种永久失配。
   */
  const saltBuf = Buffer.from(salt, 'base64');
  const oldKek = deriveKek(oldPassphrase, saltBuf);
  const newKek = deriveKek(newPassphrase, saltBuf);
  let rewrapped = 0;
  try {
    if (!checkSentinel(oldKek, enc, sentinelDek)) return { ok: false, reason: '原口令不对' };

    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      // ★ 重新包裹：把每条 key 的 DEK 从旧 KEK 换到新 KEK 下
      const rows = db.prepare('SELECT id, api_key_enc, key_dek_enc FROM providers WHERE api_key_enc IS NOT NULL AND key_dek_enc IS NOT NULL').all() as unknown as {
        id: string;
        api_key_enc: Uint8Array;
        key_dek_enc: Uint8Array;
      }[];

      for (const row of rows) {
        const aad = `provider:${row.id}:api_key`;
        const dek = unwrapDek(oldKek, row.key_dek_enc, aad);
        const wrapped = wrapDek(newKek, dek, aad);
        dek.fill(0);
        db.prepare('UPDATE providers SET key_dek_enc=? WHERE id=?').run(wrapped, row.id);
        rewrapped++;
      }

      // 哨兵也换到新 KEK
      const sentinel = makeSentinel(newKek);
      setSetting(SENTINEL_KEY, { enc: sentinel.cipher });
      setSetting(`${SENTINEL_KEY}.dek`, { enc: sentinel.wrappedDek });

      // ★ 事务内回读校验：用新 KEK 能解开刚写的哨兵，才允许 COMMIT
      const checkCipher = getSetting(SENTINEL_KEY)?.enc;
      const checkDek = getSetting(`${SENTINEL_KEY}.dek`)?.enc;
      if (!checkCipher || !checkDek || !checkSentinel(newKek, checkCipher, checkDek)) {
        throw new Error('哨兵回读校验失败');
      }

      db.exec('COMMIT');
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 回滚失败也别掩盖原始错误 */
      }
      throw e;
    }

    /**
     * ★ COMMIT 之后再换内存里的 KEK：`setKek` 内部 `Buffer.from` 拷贝，
     *   `finally` 擦局部 `newKek` 不会擦到活 KEK。若进程恰好在这两步之间被杀，
     *   重启后用新口令能解开（哨兵已经是新的），没有数据损失。
     */
    keyring.setKek(newKek);
    keyring.setMode('passphrase');
    return { ok: true, rewrapped };
  } catch (e) {
    return { ok: false, reason: `改口令失败，已回滚：${e instanceof Error ? e.message : String(e)}` };
  } finally {
    oldKek.fill(0);
    newKek.fill(0);
  }
}

export function lock(): void {
  keyring.lock();
}

/**
 * 自动模式：master key 从 configHome 取，不在 data/。
 *
 * ★★ v0.21.4：**必须先过哨兵，才配叫「解开了」**。
 *
 *   事故现场（2026-11-23）：`crypto.mode` 被写成 `auto`，可 provider 的 DEK 是用**口令**包的。
 *   启动时这里是「拿到 master.key 就直接 setKek」——校验一步都没有，
 *   于是 keyring 显示 `locked:false`、`/api/lock-state` 说已解锁，
 *   真正用 key 的时候每一条 provider 都 `Unsupported state or unable to authenticate data`，
 *   路由又把 decrypt 抛的错一律当「锁着」回 423 —— 用户看到的就是「provider 配置不可用」。
 *
 *   所以：能不能解锁**由哨兵说了算**，不由 `crypto.mode` 这一行配置说了算。
 *   哨兵验不过 → 退回口令模式（配置纠正过来），让用户拿口令解锁，而不是假装成功。
 */
export function unlockAuto(masterKey: Buffer): { ok: boolean; reason?: string } {
  const enc = getSetting(SENTINEL_KEY)?.enc;
  const dek = getSetting(`${SENTINEL_KEY}.dek`)?.enc;
  if (enc && dek && !checkSentinel(masterKey, enc, dek)) {
    // 这把 master.key 跟库里的哨兵对不上：不是「锁着」，是「用错了钥匙」
    setSetting(MODE_KEY, { plain: 'passphrase' });
    keyring.setMode('passphrase');
    return { ok: false, reason: 'master.key 与库里的哨兵不匹配（provider key 是用口令包的），已退回口令模式' };
  }
  keyring.setKek(masterKey);
  keyring.setMode('auto');
  setSetting(MODE_KEY, { plain: 'auto' });
  return { ok: true };
}

/**
 * 自动模式候选钥匙：先看 configHome 里那把（不存在就**不要造**），再看便携包的 `data/.keys`。
 *
 * ★ 为什么不再 `loadOrCreateMasterKey()`：它会「没有就新建一把」。
 *   一个临时探针脚本调过一次它，就在 APPDATA 里凭空生出一把和库毫无关系的 master.key，
 *   顺手把 `crypto.mode` 改成了 auto —— 正是上面那场事故的起点。
 *   **只在真正需要自动解锁时，才允许创建**（`ensure=true`，且由显式配置触发）。
 */
export function autoUnlockCandidates(opts: { ensure?: boolean } = {}): Buffer[] {
  const out: Buffer[] = [];
  const p = masterKeyPath();
  if (fs.existsSync(p)) {
    const raw = fs.readFileSync(p);
    if (raw.length >= 32) out.push(raw.subarray(0, 32));
  } else if (opts.ensure) {
    out.push(loadOrCreateMasterKey());
  }
  return out;
}

export function vaultReady(): boolean {
  return !keyring.locked;
}
