// adapter 注册表 + provider 配置解析（解密 key）
//
// Created by Zhili
// Executive Produced by June
import { getProvider } from '../core/repo.js';
import { decryptSecret, keyring } from '../crypto/envelope.js';
import type { Adapter, Capabilities, ProviderConfig } from './types.js';
import { AnthropicNativeAdapter } from './anthropic.js';
import { GeminiNativeAdapter } from './gemini.js';
import { MockAdapter } from './mock.js';
import { OllamaAdapter } from './ollama.js';
import { OpenAiCompatAdapter } from './openai.js';

const anthropic = new AnthropicNativeAdapter();
const gemini = new GeminiNativeAdapter();
const mock = new MockAdapter();
const ollama = new OllamaAdapter();
const openai = new OpenAiCompatAdapter();

const registry: Record<string, Adapter> = {
  mock,
  ollama,
  'openai-compat': openai,
  anthropic,
  gemini,
  custom: openai,
};

export function adapterFor(kind: string): Adapter {
  return registry[kind] ?? openai;
}

export function capabilitiesFor(kind: string, model?: string | null): Capabilities {
  const a = adapterFor(kind);
  if (kind === 'ollama' && model) return ollama.capsFor(model);
  return a.capabilities;
}

/**
 * ★ v0.21：这个 provider 的 adapter 会不会把 image part 真的发出去。
 *   self/both 的「能看」= 模型勾了 supports_vision **且** 这里为 true。
 */
export function adapterSupportsImage(kind: string, model?: string | null): boolean {
  return capabilitiesFor(kind, model).imageParts;
}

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

export { anthropic, gemini, mock, ollama, openai };
