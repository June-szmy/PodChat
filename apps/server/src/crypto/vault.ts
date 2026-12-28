// 锁状态 / 解锁 / 改口令：settings 表里的哨兵与 salt
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { getDb } from '../db/index.js';
import { getSetting, setSetting } from '../core/repo.js';
import { listProxyAuthScopes, proxyAuthAad, readProxyAuthRecord } from '../core/proxy-config.js';
import { resetOutboundProxyAgents } from '../core/outbound.js';
import { invalidateGoogleTokenCache } from '../providers/google-auth.js';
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
  needsSetup: boolean;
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
  const needsSetup =
    keyring.locked &&
    !salt &&
    !getSetting(SENTINEL_KEY)?.enc &&
    !getSetting(`${SENTINEL_KEY}.dek`)?.enc;
  return {
    locked: keyring.locked,
    mode: currentMode(),
    hasPassphrase: hasPassphrase(),
    needsSetup,
    salt,
    scrypt: { N: 1 << 17, r: 8, p: 1 },
  };
}

/**
 * ★★ v1.9.1：口令操作**整段单飞**。
 *
 *   只串行「派生」不够：A 读到旧哨兵 → B 改口令提交 → A 再用旧快照把 KEK/哨兵写回，
 *   会留下「旧口令能解、新口令解不开」的终态。`lock()` 也要走同一道闸 ——
 *   否则「派生完正要 setKek」和「刚 lock 掉 KEK」交错，锁了会被写回已解。
 *
 *   闸只覆盖口令操作（解锁 / 改口令 / 首次设口令 / 主动上锁），日常加解密不等它。
 */
let passphraseQueue: Promise<unknown> = Promise.resolve();
export function withPassphraseOp<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = passphraseQueue.then(fn, fn);
  passphraseQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 设置/首次设置口令：建 salt + 哨兵（调用方必须已在闸内） */
async function setPassphraseLocked(passphrase: string): Promise<void> {
  if (!passphrase || passphrase.length < 4) throw new Error('口令至少 4 个字符');
  let salt = getSetting(SALT_KEY)?.plain;
  if (!salt) {
    const buf = newSalt();
    salt = buf.toString('base64');
    setSetting(SALT_KEY, { plain: salt });
  }
  const kek = await deriveKek(passphrase, Buffer.from(salt, 'base64'));
  const sentinel = makeSentinel(kek);
  // 存两段：哨兵密文（pack 过的 iv|tag|data）+ 被 KEK 包裹的 DEK
  setSetting(SENTINEL_KEY, { enc: sentinel.cipher });
  setSetting(`${SENTINEL_KEY}.dek`, { enc: sentinel.wrappedDek });
  keyring.setKek(kek);
  keyring.setMode('passphrase');
  setSetting(MODE_KEY, { plain: 'passphrase' });
}

/** 设置/首次设置口令 */
export function setPassphrase(passphrase: string): Promise<void> {
  return withPassphraseOp(() => setPassphraseLocked(passphrase));
}

/** 口令解锁：用哨兵验，不要拿 GCM 解密报错当判据 */
export function unlockWithPassphrase(passphrase: string): Promise<{ ok: boolean; reason?: string }> {
  return withPassphraseOp(async () => {
    const salt = getSetting(SALT_KEY)?.plain;
    const enc = getSetting(SENTINEL_KEY)?.enc;
    const dek = getSetting(`${SENTINEL_KEY}.dek`)?.enc;
    if (!salt || !enc || !dek) {
      // 没设过口令：视为首次设置（在闸内直接调内部实现，不能再进闸，会自锁）
      await setPassphraseLocked(passphrase);
      return { ok: true };
    }
    const kek = await deriveKek(passphrase, Buffer.from(salt, 'base64'));
    if (!checkSentinel(kek, enc, dek)) {
      kek.fill(0);
      return { ok: false, reason: '口令不对' };
    }
    keyring.setKek(kek);
    keyring.setMode('passphrase');
    return { ok: true };
  });
}

/**
 * 改口令：★ 必须把所有 provider 的 DEK 用新 KEK 重新包裹（DESIGN §11.2）。
 * 只重包裹 DEK，密文本身不动——这就是信封加密的意义。
 * 如果只换哨兵不重包裹，旧 DEK 就永远解不开了，所有 key 静默失效。
 */
export function changePassphrase(oldPassphrase: string, newPassphrase: string): Promise<{ ok: boolean; reason?: string; rewrapped?: number }> {
  return withPassphraseOp(() => changePassphraseLocked(oldPassphrase, newPassphrase));
}

/** 改口令本体（调用方必须已在闸内） */
async function changePassphraseLocked(oldPassphrase: string, newPassphrase: string): Promise<{ ok: boolean; reason?: string; rewrapped?: number }> {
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
  const oldKek = await deriveKek(oldPassphrase, saltBuf);
  const newKek = await deriveKek(newPassphrase, saltBuf);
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

      // ★ R3b：代理凭据的 DEK 也要一起从旧 KEK 换到新 KEK；缺半行跳过并 warn。
      for (const scope of listProxyAuthScopes()) {
        const rec = readProxyAuthRecord(scope);
        if (!rec) continue;
        const aad = proxyAuthAad(scope);
        const dek = unwrapDek(oldKek, rec.wrappedDek, aad);
        let wrapped: Buffer;
        try {
          wrapped = wrapDek(newKek, dek, aad);
          // 立刻用新 KEK 回读验证可解，失败就抛错回滚整个改口令事务
          const check = unwrapDek(newKek, wrapped, aad);
          check.fill(0);
        } finally {
          dek.fill(0);
        }
        db.prepare('UPDATE settings SET value_enc=? WHERE key=?').run(wrapped, rec.dekKey);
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
    invalidateGoogleTokenCache();
    return { ok: true, rewrapped };
  } catch (e) {
    return { ok: false, reason: `改口令失败，已回滚：${e instanceof Error ? e.message : String(e)}` };
  } finally {
    oldKek.fill(0);
    newKek.fill(0);
  }
}

export function lock(): Promise<void> {
  return withPassphraseOp(() => {
    keyring.lock();
    invalidateGoogleTokenCache();
    resetOutboundProxyAgents();
  });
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
