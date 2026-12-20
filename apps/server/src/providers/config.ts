// provider 配置解析（解密 key）与 Vault 锁定/密钥错配错误
// 独立于 adapter 注册表（index.ts），避免 adapter → google-auth → index → adapter 的 ESM 初始化循环依赖
//
// Created by Zhili (extracted to config.ts by 知鱼)
// Executive Produced by June
import { getProvider } from '../core/repo.js';
import { decryptSecret, keyring } from '../crypto/envelope.js';
import type { ProviderConfig } from './types.js';

/**
 * ★★ v0.21.4：把「锁着」和「钥匙不对」分成两个错误。
 *
 *   以前 `providerConfig` 只会抛两种东西：`LOCKED: …` 和 GCM 的
 *   `Unsupported state or unable to authenticate data`。路由统一 `catch → 423`，
 *   于是「master.key 跟库对不上」被显示成「锁着」——去解锁也解不开，因为问题不在锁。
 *   现场表现就是用户报的那句「provider 配置不可用」。
 */
export class VaultLockedError extends Error {
  readonly code = 'LOCKED';
  constructor() {
    super('LOCKED: 会话处于锁定状态，请先解锁');
  }
}

export class VaultKeyMismatchError extends Error {
  readonly code = 'KEY_MISMATCH';
  constructor(providerLabel: string) {
    super(`KEY_MISMATCH: 「${providerLabel}」的 API key 解不开——库里的密钥不是用当前这把钥匙加密的（多半是 master.key 与口令不是同一套）`);
  }
}

/** 解密 provider 的 key；未解锁抛 LOCKED，解不开抛 KEY_MISMATCH */
export function providerConfig(providerId: string): ProviderConfig {
  const row = getProvider(providerId);
  if (!row) throw new Error(`provider 不存在：${providerId}`);
  let apiKey: string | null = null;
  if (row.api_key_enc && row.key_dek_enc) {
    let kek: Buffer;
    try {
      kek = keyring.peek();
    } catch {
      throw new VaultLockedError();
    }
    try {
      apiKey = decryptSecret(kek, row.api_key_enc, row.key_dek_enc, `provider:${row.id}:api_key`);
    } catch {
      throw new VaultKeyMismatchError(row.label ?? row.id);
    }
  }
  let extra: Record<string, unknown> = {};
  if (row.extra_json) {
    try {
      extra = JSON.parse(row.extra_json) as Record<string, unknown>;
    } catch {
      extra = {};
    }
  }
  return { id: row.id, kind: row.kind, baseUrl: row.base_url, apiKey, extra };
}
