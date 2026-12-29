// mock provider：开发 / CI / P0 验收用（DESIGN §2.7）
// 回声 + 可编排延迟 + 可注入 [pass] / tool_call / error
//
// Created by Zhili
// Executive Produced by June
import type { Adapter, Capabilities, ProviderConfig, StreamChunk, StreamRequest } from './types.js';
import { ProviderError } from './types.js';

export interface MockScript {
  /** 直接回固定文本；不填则回声 */
  text?: string;
  /** 每块延迟（毫秒），默认 20 */
  chunkDelayMs?: number;
  /** 总延迟（模拟慢模型），默认 0 */
  delayMs?: number;
  /** 只吐出思考（reasoning_content），不吐正文 —— 复现「想完就停」的 thinking 模型（v0.14.8） */
  reasoning?: string;
  /** 以 [pass] 开头，模拟 agent 拒绝发言 */
  pass?: boolean;
  /** 注入一次工具调用 */
  toolCall?: { name: string; args: Record<string, unknown> };
  /**
   * ★ v0.15.1：注入一次**参数坏掉**的工具调用（argsText 原样吐出去，故意不是合法 JSON）。
   *   用来验「输出被截断 → 参数断在半截」这条路：以前会静默变成空参数、报「路径为空」。
   */
  toolCallRaw?: { name: string; argsText: string };
  /** ★ v0.15.1：覆盖 finishReason（`length` 用来模拟撞输出上限被截断） */
  finishReason?: string;
  /** 抛错 */
  error?: { code: string; message: string };
  /** 一次性覆盖文本（按调用次数取，取完回落到 text） */
  script?: string[];
  /**
   * ★★ 2026-11-25：覆盖这次调用的 usage（`tokens_in` / `tokens_out` / `cached`）。
   *
   *   为什么需要：`usage` 那条 P0 bug（多轮工具只记最后一轮）修完之后要能验「累加对不对」。
   *   默认的 mock usage 是按 prompt 长度算的，**每一轮都不太一样**，断言只能写得很松。
   *   给个固定值就能写硬断言：3 轮 × `tokens_in: 100` → 落库必须是 300。
   *
   *   ★ `usageFrames` 是给「同一个流里发多次 usage」那个坑准备的（供应商补发完整值时），
   *     设成 2 就会在流里连发两帧同样的 usage —— 验「按 request 覆盖、不是按帧累加」。
   */
  usage?: { tokens_in?: number; tokens_out?: number; cached?: number };
  /** 这个流里发几次 usage 帧（默认 1；设 2 用来验「流内重复帧不会 double」） */
  usageFrames?: number;
}

/** 全局脚本队列：测试可以预先塞入，按顺序出队 */
const scriptQueue: MockScript[] = [];
/**
 * 每次调用记录，便于测试断言。
 * ★ 2026-11-20 加 `last`（最后一条 user 正文 / 没 user 时取 system 尾部，上限 4000 字）：
 *   摘要质量验收要能看到「摘要 prompt 到底喂了什么」——尤其是 system_note / tool_result
 *   有没有混进去、绝对日期有没有被渲染出来。以前只能断言结果，喂了什么都看不见。
 */
export const mockCalls: { at: number; model: string; messages: number; last: string; roles?: string[] }[] = [];

export function enqueueMockScript(s: MockScript): void {
  scriptQueue.push(s);
}

export function clearMockScripts(): void {
  scriptQueue.length = 0;
  mockCalls.length = 0;
}

export function mockCallCount(): number {
  return mockCalls.length;
}

const CAPS: Capabilities = {
  tools: 'native',
  jsonSchema: true,
  systemRole: true,
  streamUsage: true,
  promptCache: 'none',
  contextWindow: 32768,
  maxOutput: 2048,
  // ★ v0.21：mock 不发图（验收用假端点抓请求体，不走 mock 的多模态）
  imageParts: false,
  /**
   * ★★ 2026-11-26：mock **开**原生 tool role —— 这样「原生回灌」那条路
   *   也能被整套验收跑到（不然它只在真 provider 上生效，本地永远测不着）。
   *   mock 是内存里的假实现，认不认 tool 消息由我们自己说了算，不会 400。
   */
  nativeToolRole: true,
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderError('ABORTED', '用户中断'));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(new ProviderError('ABORTED', '用户中断'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** v0.21：content 可能是 part 数组（带图/视频），mock 输出可读回显标记 */
function contentText(c: string | import('./types.js').ContentPart[]): string {
  if (typeof c === 'string') return c;
  return c
    .map((p) => {
      if (p.type === 'text') return p.text;
      if (p.type === 'video_inline') return '[视频:inline]';
      if (p.type === 'video_file_uri') return '[视频:uri]';
      return '[图片]';
    })
    .join('\n');
}

/**
 * 从最后一条 user 消息里取出可回声的内容（剥掉装配器加的段标题）。
 *
 * ★★ 2026-11-26：原生 tool role 回灌之后，「最后一条 user」**不再是**工具结果那条 ——
 *   工具结果现在是一条 `role:'tool'`。如果还只认 `role:'user'`，
 *   这一步会取到**上一轮的原始提问**（或者更早），回声就回错东西。
 *   所以：**最后一条 `user` 或 `tool`** 都算「这一轮最新的输入」。
 */
function lastUserText(req: StreamRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role !== 'user' && m.role !== 'tool') continue;
    const content = contentText(m.content);
    const idx = content.lastIndexOf('## 现在');
    if (idx >= 0) {
      let rest = content.slice(idx + '## 现在'.length);
      rest = rest.replace(/^(?:[（(][^）)\n]*[）)])?[ \t]*\r?\n?/, '');
      rest = rest.replace(/^【本轮其他人都选择了不发言[^\n]*】\r?\n?/, '');
      const trimmed = rest.trim();
      if (trimmed) return trimmed;
      continue;
    }
    const trimmed = content.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/** 从 system prompt 里抓出 agent 名字（回声用） */
function guessName(req: StreamRequest): string {
  const sysMsg = req.messages.find((m) => m.role === 'system');
  const sys = sysMsg ? contentText(sysMsg.content) : '';
  const m = sys.match(/你是\s*「?([^\n，,。]{1,12}?)」?[，,。\n]/);
  return m?.[1] ?? 'mock';
}

export class MockAdapter implements Adapter {
  readonly kind = 'mock';
  readonly capabilities = CAPS;

  async *stream(req: StreamRequest, _cfg: ProviderConfig): AsyncGenerator<StreamChunk, void, unknown> {
    const script = scriptQueue.shift() ?? {};
    {
      // ★ 抓「这次到底喂了什么」再推记录：摘要验收靠它看 prompt 内容
      const sysMsg = req.messages.find((m) => m.role === 'system');
      const sys = sysMsg ? contentText(sysMsg.content) : '';
      const lastUser = lastUserText(req);
      // 上限 4000 字：够看清摘要 prompt 里的日期与段标题，又不至于把 mock 记录撑爆
      /**
       * ★★ 2026-11-26：顺手把**消息角色序列**也记下来（`roles`）。
       *   原生 tool role 回灌要验「到底有没有发 `role:'tool'`」，而以前只看得到
       *   `messages` 的**条数**、看不到角色 —— 假端点那套才录请求体，mock 这套录不了。
       *   现在 `roles` 一眼能看出 `['system','user','assistant','tool']` 这种形状。
       */
      mockCalls.push({
        at: Date.now(),
        model: req.model,
        messages: req.messages.length,
        last: (lastUser || sys).slice(-4000),
        roles: req.messages.map((m) => m.role),
      });
    }
    const callIndex = mockCalls.length - 1;

    if (script.error) {
      throw new ProviderError(script.error.code, script.error.message);
    }
    // 环境变量可把 mock 调慢，用于「流式中途 kill 进程」的验收
    const envDelay = Number(process.env.PODCHAT_MOCK_DELAY_MS || 0);
    const delay = (script.delayMs ?? 0) + envDelay;
    await sleep(delay, req.signal);

    /** ★ v0.14.8：只吐思考不吐正文（复现 thinking 模型的「想完就停」） */
    if (script.reasoning) {
      yield { reasoning: script.reasoning };
      await sleep(script.chunkDelayMs ?? 0, req.signal);
    }

    const userText = lastUserText(req);
    const name = guessName(req);
    let full =
      script.script?.[callIndex] ??
      script.text ??
      (script.pass ? '[pass]' : `${name}：收到「${userText.slice(0, 40)}」，这是 mock 回声。`);

    if (script.pass && !script.text) full = '[pass]';

    if (script.toolCall) {
      // 先吐一句正文，再吐工具调用
      const head = full.slice(0, Math.ceil(full.length / 2));
      yield { delta: head };
      await sleep(script.chunkDelayMs ?? 20, req.signal);
      const argsText = JSON.stringify(script.toolCall.args);
      yield { toolCallDelta: { index: 0, id: `call_${callIndex}`, name: script.toolCall.name, argsText } };
      yield { delta: full.slice(head.length), done: true, finishReason: script.finishReason ?? 'tool_calls' };
      for (let k = 0; k < Math.max(1, script.usageFrames ?? 1); k++) {
        yield { usage: { tokens_in: 100, tokens_out: 20, model: req.model, ...(script.usage ?? {}) } };
      }
      return;
    }

    /**
     * ★ v0.15.1：参数坏掉的工具调用（模拟「输出撞上限被截断」）。
     *   故意不经过 JSON.stringify —— 要的就是半截 JSON。
     */
    if (script.toolCallRaw) {
      yield { delta: full };
      await sleep(script.chunkDelayMs ?? 20, req.signal);
      yield { toolCallDelta: { index: 0, id: `call_${callIndex}`, name: script.toolCallRaw.name, argsText: script.toolCallRaw.argsText } };
      yield { done: true, finishReason: script.finishReason ?? 'length' };
      yield { usage: { tokens_in: 100, tokens_out: script.finishReason ? 8192 : 20, model: req.model, ...(script.usage ?? {}) } };
      return;
    }

    // 按 6 字一块流式吐（模拟打字机）
    const chunkSize = 6;
    const delayMs = (script.chunkDelayMs ?? 20) + Number(process.env.PODCHAT_MOCK_CHUNK_MS || 0);
    for (let i = 0; i < full.length; i += chunkSize) {
      if (req.signal?.aborted) throw new ProviderError('ABORTED', '用户中断');
      yield { delta: full.slice(i, i + chunkSize) };
      if (i + chunkSize < full.length) await sleep(delayMs, req.signal);
    }
    const tokensIn = Math.ceil(
      req.messages.reduce((n, m) => n + m.content.length, 0) / 3,
    );
    const tokensOut = Math.ceil(full.length / 3);
    /**
     * ★ 2026-11-25：`script.usage` 能覆盖这一帧（`usageFrames` 控制发几帧）。
     *   走 toolCall / toolCallRaw 的路径也有同样的覆盖 —— 三处口径保持一致，
     *   否则「验累加」的脚本得同时记住哪条路有覆盖、哪条没有。
     */
    for (let k = 0; k < Math.max(1, script.usageFrames ?? 1); k++) {
      yield { usage: { tokens_in: tokensIn, tokens_out: tokensOut, model: req.model, ...(script.usage ?? {}) } };
    }
    yield { done: true, finishReason: script.finishReason ?? 'stop' };
  }

  async test(): Promise<{ ok: boolean; detail: string; models?: string[] }> {
    return { ok: true, detail: 'mock provider 总是可用（开发/CI 用）', models: ['mock-echo'] };
  }

  async listModels(): Promise<string[]> {
    return ['mock-echo'];
  }
}

/** 供测试直接调用：模拟 gate 的 8-token 判定 */
export function mockGateAnswer(speak: boolean, reason = ''): MockScript {
  return { text: JSON.stringify({ speak, reason }), chunkDelayMs: 0 };
}
