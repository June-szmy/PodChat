// adapter 注册表 + provider 配置解析（解密 key）
//
// Created by Zhili
// Executive Produced by June
import type { Adapter, Capabilities } from './types.js';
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

export { VaultLockedError, VaultKeyMismatchError, providerConfig } from './config.js';

export { anthropic, gemini, mock, ollama, openai };
