// 前端类型（与 server 的 DTO 对齐）
//
// Created by Zhili
// Executive Produced by June
export type MessageStatus = 'queued' | 'streaming' | 'done' | 'error' | 'interrupted' | 'aborted';
export type MessageKind = 'text' | 'pass' | 'image' | 'video' | 'file' | 'tool_call' | 'tool_result' | 'system_note' | 'summary_marker' | 'memory_op' | 'sticker';

export interface Usage {
  model?: string;
  tokens_in?: number;
  tokens_out?: number;
  cached?: number;
  latency_ms?: number;
  cost?: number;
}

/** 「它为什么这么说」快照（DESIGN §8.7）：注入了哪些记忆 + 三层用量 */
export interface WhyInjected {
  at: number;
  sessionId: string;
  segments: { name: string; tokens: number; items?: number; dropped?: number }[];
  budget: { total: number; used: number; ratio: number };
  memories: {
    id: string;
    text: string;
    tier: string;
    score: number;
    recency?: number;
    importance?: number;
    relevance?: number;
    via?: string;
  }[];
  tiers: {
    l1: { messages: number; tokens: number };
    l2: { chars: number; tokens: number };
    l3: { block: string; chars: number; limit: number }[];
    archival: { total: number; injected: number };
  };
  /**
   * ★ v0.13.4：这一轮表情清单的 epoch 快照。
   *   回答「为什么这轮它没用那张表情」—— 没有它只能靠猜。
   */
  epoch?: {
    seq: number;
    seenVersion: number;
    at: number;
    hash: string;
    shown: number;
    omitted: number;
    pinned: number;
    rotated: number;
    total: number;
    mode: 'all' | 'pinned' | 'rotating';
  } | null;
}

export interface VideoKeyframe {
  blob: string;
  tsSec: number;
  tsEndSec?: number;
  gridRows?: number;
  gridCols?: number;
  gridFrames?: number;
  mime?: string;
  size?: number;
  bytes?: number;
}

/** 消息附件（拖拽发图 / 粘贴图片 / 视频，DESIGN §10.3）：blob 是内容寻址 hash，读走 /api/blobs/:blob */
export interface Attachment {
  blob: string;
  name?: string;
  mime?: string;
  size?: number;
  /**
   * ★ v1.17.4（5a）：只有 agent `send_file` / 长回复兜底落库的附件有虚拟路径；
   *   用户上传 / 旧消息没有就是没有（不按名字猜、不回填）。
   */
  path?: string;
  /** 只有图片有；非图片走 video / file 卡片 */
  image?: boolean;
  /** ★ v1.21.0：视频附件标记与元数据 */
  video?: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  posterBlob?: string;
  keyframes?: VideoKeyframe[];
  /** 前端算出来的展示尺寸（可选，避免抖动） */
  w?: number;
  h?: number;
}

export interface Message {
  id: string;
  chatId: string;
  sessionId: string;
  seq: number;
  senderKind: 'user' | 'agent' | 'system';
  senderId: string | null;
  kind: MessageKind;
  status: MessageStatus;
  attemptIdx: number;
  roundToken: string | null;
  body: {
    text: string;
    reasoning?: string;
    /**
     * ★★ v1.1：一轮里每一跳结束时的**拼接后字符偏移**（UTF-16 code unit）。
     *   服务端在拼正文的同一处算出来，前端用它切段、画「发言 → 工具 → 再发言」的间隔。
     *   ★ 只有真的多段（≥2 处发言）才有这个字段。
     */
    spoken_breaks?: number[];
    /**
     * ★★ v1.2：**每一刀之后调了哪些工具**（含重复，按调用顺序），和 `spoken_breaks` 恒等长。
     *
     *   ★ 三种值语义不同、**渲染必须分叉**：
     *     `undefined` = 老消息（不知道调了什么）→ 老文案
     *     `[]`        = 新消息但这一跳工具没执行（预算用尽）
     *     有值        = 按名字计次，最多列 3 种，末尾「共 N 次」
     *   详见 `lib/spoken.ts` 的 `describeToolBreak()`。
     */
    tools_after_segment?: string[][];
    replyTo?: string | null;
    /** ★ v1.22.6（#9）：归属的父回复消息 ID（绝不复用 replyTo） */
    parentMsgId?: string;
    /** ★ v1.22.6（#9）：在父回复下的挂载槽位（缺省按 'after_tools'） */
    parentAttachSlot?: 'before_tools' | 'after_tools';
    mentions?: string[];
    attachments?: Attachment[];
    /** ★ v1.20.0：AI 生图消息元数据（由 generate_image 工具落库） */
    generated?: {
      modelKey: string;
      providerId: string;
      modelId: string;
      protocol: string;
      prompt: string;
      revisedPrompt?: string;
    };
    /** 识图描述（DESIGN §22）：和 text 并列，气泡上要显示 */
    imageText?: string[];
    /** ★ v1.21.0：视频转述数组（按视频序列 videoIdx 对齐） */
    videoText?: string[];
    /** ★ v1.21.0：视频理解状态 / 审计元数据 */
    video?: {
      mode?: 'off' | 'vlm' | 'self' | 'both';
      effective?: 'off' | 'vlm' | 'self' | 'both';
      delivery?: 'native' | 'keyframes' | 'none';
      keyframes?: number;
      status?: 'pending' | 'done' | 'skipped' | 'error';
      skippedReason?: string;
      reason?: string;
      fallback?: string;
      error?: string;
      [key: string]: unknown;
    };
    why?: WhyInjected;
    /**
     * ★★ v0.13.4：这一轮的产出状态（三态），替代 v0.13.2 的布尔 `noop`。
     *   - pass：主动不说 → 淡字
     *   - noop_with_trace：没说话但工具干了事 → 可折叠 trace
     *   - empty_completion：**故障** → 可见异常 + 重试
     */
    turn_outcome?: 'pass' | 'noop_with_trace' | 'empty_completion';
    /** ★ 2026-12-01：群规则禁止 pass，模型仍回了 `[pass]`（按 pass 折叠，留痕） */
    pass_forced?: boolean;
    /** 人话痕迹（后两种才有） */
    trace?: string;
    /**
     * ★★ v0.21.5：长回复折叠信息。
     *   ★ `body.text` 是**全文**；这个字段只说「气泡默认折到第几字」。
     *   以前服务端把正文直接换成 300 字残句，上下文和摘要跟着吃残句。
     */
    trimmed?: { filePath: string; chars: number; charsKept: number };
    /**
     * ★★ v0.21.5：这一轮失败的原因，带「已经说到第几字」。
     *   `partial=true` = 说到一半断的（上游掐流），不是零输出。
     */
    error?: { code: string; message: string; detail?: string; note?: string; chars?: number; partial?: boolean; retryAfterMidnightSec?: number };
    /**
     * ★ v0.15.1：这一次回复被输出上限截断（`finish_reason=length`）。
     *   以前截断和正常说完在界面上一样，用户只能看到下游那些误导性的错（「路径为空」）。
     */
    truncated?: {
      finish: string;
      tokens_out?: number;
      text_chars?: number;
      rounds?: number;
      broke_tool_args?: boolean;
    };
    /** ★ v0.15.1：有工具调用的参数不是合法 JSON（被截断/吐坏了），这次没执行 */
    bad_args?: { name: string; chars: number }[];
    /**
     * ★ v0.21：这一轮的识图事实（配置档 / 生效档 / 带了几张 / 为什么没带）。
     *   气泡显示 `effective`，不显示 `mode`（配置档 ≠ 生效档）。
     */
    vision?: {
      mode: 'off' | 'vlm' | 'self' | 'both';
      effective: 'off' | 'vlm' | 'self' | 'both';
      images: number;
      dropped?: { msgId: string; imageIndex: number; name?: string; reason: string }[];
      described?: number;
      bytes?: number;
      base64Bytes?: number;
      est_tokens?: number;
      fallbacks?: string[];
      error?: string;
    };
    /** ★ 工具结果的完整载荷（只有 kind='tool_result' 有；折叠卡片展开时用） */
    toolResult?: { name: string; ok: boolean; result: unknown }[];
    /**
     * ★ v0.19：这一轮用的模型档位（只有「省电档」或「发生回退」时才写）。
     *   fallback: no_alt / bad_alt / bad_tier / no_tools；runtime_fallback: model_unavailable
     */
    tier?: {
      tier: 'primary' | 'alt';
      model: string | null;
      fallback?: string;
      runtime_fallback?: string;
      latched?: boolean;
    };
  };
  usage: Usage | null;
  createdAt: number;
  /** ★ v1.17.2（schema v15）：agent 完成时刻；无 / user 为 null 或缺失（展示回退 createdAt） */
  completedAt?: number | null;
  deleted: number;
  /**
   * ★ v0.10.1（schema v7）：抽签元数据，只挂在 user 消息上。
   *   「它凭什么说话」的可解释性靠它 —— 前端的小浮层读这个。
   */
  pick?: {
    seed: number;
    speakers: string[];
    mentioned: string[];
    invalidMentions: { token: string; reason: 'not_member' | 'disabled' | 'external' }[];
    mentionAll: boolean;
    truncated: string[];
    pool: string[];
    cooling: string[];
    poolWindow: number;
    poolSize: number;
    poolMode: string;
    mentionMode: string;
    gateMode: string;
    maxAutoTurns: number;
    maxAgentChain: number;
    maxSpeakers: number;
    estCallsUpper: number;
    tempPolicy?: { noPool?: boolean };
  } | null;
  /** 抽签理由的短标签（mention / pooled / empty_pool / …） */
  pickReason?: string | null;
}

/** ★ v0.13 表情。模型只看到 `label`，看不到 `blob` —— 这是整个功能的设计前提。 */
export interface StickerDto {
  id: string;
  blob: string;
  thumb: string | null;
  label: string;
  aliases: string[];
  scope: 'global' | 'agent';
  ownerId: string | null;
  uses: number;
  lastUsedAt: number | null;
  createdAt: number | null;
  /**
   * ★ v0.22：`1` = 归一化之后和别的表情撞了键，**暂不参与命中**（服务端 `reconcileStickerConflicts` 算的）。
   *   `GET /api/stickers` 一直有回这个字段（直接回 `listStickers()` 的原始对象），只是类型里漏了。
   *   内联渲染必须按它跳过 —— 宁可不渲，不渲错。
   */
  conflict?: boolean;
}

export interface Agent {
  id: string;
  name: string;
  handle: string | null;
  /** ★ v0.20：'hosted' = 本站托管；'external' = 在别处跑、靠 key 接入 */
  kind?: 'hosted' | 'external';
  persona: string;
  persona_extra: unknown;
  avatar_blob: string | null;
  avatar_thumb_blob: string | null;
  avatar_focus: string | null;
  accent_color: string | null;
  provider_id: string | null;
  model_id: string | null;
  params: { temperature?: number; top_p?: number; max_tokens?: number; reasoning?: string } | null;
  memory_policy: unknown;
  speak_weight: number;
  last_spoke_at: number | null;
  enabled: number;
  /** ★ v1.16.0（R4a）：外部 agent 运行时在线态与最后活跃时间戳（hosted 不含） */
  online?: boolean;
  last_seen_at?: number | null;
}

export interface ChatRules {
  speak_policy: 'mention' | 'pooled';
  mention_mode: 'exclusive' | 'plus';
  pool_window: number;
  pool_size: number;
  pool_mode: 'once' | 'merge';
  agent_can_pass: boolean;
  gate_mode: 'off' | 'local' | 'llm';
  /** ★ 2026-12-01：自动摘要三态（inherit/on/off） */
  summary_mode: 'inherit' | 'on' | 'off';
  /** ★ 2026-12-01：群规则来源（inherit = 跟随全局策略；custom = 独立配置） */
  rules_mode: 'inherit' | 'custom';
  min_speakers: number;
  max_speakers_per_round: number;
  /** ★ 2026-11-26：每人每轮最多说几次（默认 1）。被点名的人不受它限制 */
  max_speaks_per_agent: number;
  max_agent_chain: number;
  maxAutoTurns: number;
  poolBudget: number;
  auto_continue: boolean;
  cooldown_seconds: number;
  cooldown_max: number;
  cooldown_scope: 'continue' | 'all';
  budget_max_tokens: number;
  budget_max_cost: number;
  /**
   * ★ v0.12 刹车总开关。
   *   `true` = 所有 agent 闭嘴（不抽人、不接龙、@ 也不回），用户消息照存。
   *   `safe_mode_until` 是自动恢复时间戳，null = 只能手动解除。
   */
  safe_mode?: boolean;
  safe_mode_until?: number | null;
  safe_mode_reason?: string;
  safe_mode_at?: number | null;
  /** ★ v0.19：房间模型档位。primary = 主档（默认），alt = 省电档 */
  model_tier?: 'primary' | 'alt';
}

export interface LastMessagePreview {
  id: string;
  seq: number;
  sender_kind: 'user' | 'agent' | 'system';
  sender_id: string | null;
  kind: MessageKind;
  text: string;
  at: number;
}

export interface Chat {
  id: string;
  kind: 'dm' | 'group';
  /**
   * ★ v0.11：DM 也能有标题了。显示规则是 `「agent名 - 自定义标题」`
   *   （见 `lib/chatname.ts` 的 `dmTitle`），后端只存不拼。
   */
  title: string | null;
  avatar_blob: string | null;
  avatar_thumb_blob: string | null;
  rules: ChatRules;
  /** ★ v1.22.7：持久化单调规则纪元与单群规则版本号（防乱序覆盖） */
  rulesEpoch?: number;
  rulesRev?: number;
  archived: number;
  members: string[];
  updated_at: number | null;
  /** ★ 2026-12-01：左栏预览。服务端批量下发；主动/更新回执可能是 null。 */
  last_message?: LastMessagePreview | null;
  /**
   * ★★ v0.21.12：置顶 / 免打扰。
   *
   *   服务端存在 `chats.pinned_json` 里，DTO 统一吐**布尔**（不是 `undefined` / `0`），
   *   前端不用再判三种假值。老库没有这两个字段时是 `false`。
   *
   *   ★ `updated_at` 不会被「置顶」改动 —— 服务端 `setChatFlags()` 已经不刷它了。
   *     否则「置顶一下自己就跳到置顶块最上面」，不是用户要的。
   */
  pinned: boolean;
  muted: boolean;
  /**
   * ★ v1.7：谁建的群。`created_by` 是外部 agent 的 id（NULL = 内部建的/存量）；
   *   `created_by_name` 是它的名字，agent 被删后是 null（界面显示「已删除的外部 agent」）。
   */
  created_by?: string | null;
  created_by_name?: string | null;
}

export interface Provider {
  id: string;
  label: string;
  kind: string;
  base_url: string;
  extra_json: string | null;
  has_key: boolean;
  api_key_masked: string | null;
}

export interface LockState {
  locked: boolean;
  mode: 'passphrase' | 'auto';
  hasPassphrase: boolean;
  needsSetup?: boolean;
  salt: string | null;
  scrypt: { N: number; r: number; p: number };
}

/** 外观：浅色 / 夜间（深灰）/ 跟随系统 */
export type ThemeMode = 'light' | 'dark' | 'auto';

/** 界面偏好（跟用户资料卡是两件事：资料进 prompt，偏好只影响界面） */
export interface Prefs {
  /** 进入私聊时自动打开档案卡浮层 */
  dmAutoCard: boolean;
  /** 外观（v0.14.3） */
  theme: ThemeMode;
  /** ★ v0.21.9：金额显示单位（全站跟随；账本永远存人民币） */
  costUnit: 'cny' | 'usd';
  /** ★ 2026-12-01：工具卡显示模式（纯视图，不影响导出/统计） */
  toolCards: 'all' | 'errors';
}

import type { CoreLimits } from './corelimits.ts';

export type { CoreLimits };

export interface CoreLimitsResponse {
  limits: CoreLimits;
  version: number;
  defaults: CoreLimits;
  totalMax: number;
  singleMax: number;
  personaMin: number;
}

export interface CoreBlockItem {
  block: 'relation' | 'rules';
  owner: 'agent';
  text: string;
  limit: number;
  disabled: boolean;
  overLimit: boolean;
  description: string;
}

export interface VideoExtractConfig {
  maxUploadBytes: number;
  keyframeCount: number;
  keyframeMaxBytes: number;
}

export interface GifExtractConfig {
  maxFrames: number;
}

export interface Bootstrap {
  /** ★ v0.11：`name` 来自用户资料卡；`id` 永远是 `user:june`（历史消息主键） */
  me: { id: string; name: string; avatar?: string | null; bio?: string };  agents: Agent[];
  chats: Chat[];
  providers: Provider[];
  lock: LockState;
  version: string;
  prefs: Prefs;
  /** ★ v0.21.9：汇率（1 美元 = ? 元）；`cnyPerUsd <= 0` = 未设 */
  fx?: { cnyPerUsd: number };
  /** ★ v0.21.11：左栏顺序表版本号（0 = 没排过，按 updated_at 自动排序） */
  chatOrderRev?: number;
  /** ★ v1.9.0：会话列表布局（服务端 `ui.chat_layout` 是真源；旧服务端没有这个字段时回落 grouped） */
  chatLayout?: 'flat' | 'grouped';
  /** ★ v1.20.2：全局人设与 L3 核心记忆字数上限及版本号 */
  coreLimits?: CoreLimits;
  coreLimitsVersion?: number;
  /** ★ v1.22.3：前端视频离线抽帧与上传阈值配置（随 /api/bootstrap 下发） */
  videoExtract?: VideoExtractConfig;
  /** ★ v1.22.9：前端动态 GIF 分片雪碧图最大抽帧数配置（随 /api/bootstrap 下发） */
  gifExtract?: GifExtractConfig;
  /** ★ v1.22.7：持久化单调规则纪元（与单群 rulesRev 组成全序版本） */
  rulesEpoch?: number;
}

// ---------------------------------------------------------------- v1.20.0 生图与按日预算 DTO

export type ImageGenProtocolSetting = 'auto' | 'openai' | 'gemini_generate' | 'gemini_imagen';

export interface ImageGenCandidateDto {
  key: string;
  note: string;
  enabled: boolean;
  provider_id: string;
  model_id: string;
  protocol: ImageGenProtocolSetting;
  defaultSize: string;
  aspectRatio: string;
  quality: string;
  estimatedCostCny: number;
  priceCurrency: 'CNY' | 'USD' | null;
}

export interface ImageGenCandidateStatusDto {
  key: string;
  enabled: boolean;
  configured: boolean;
  vaultLocked: boolean;
  ready: boolean;
  unpriced: boolean;
}

export interface ImageGenConfigDto {
  enabled: boolean;
  defaultModelKey: string | null;
  timeoutMs: number;
  maxPerTurn: number;
  maxPerDay: number;
  candidates: ImageGenCandidateDto[];
}

export interface ImageGenStateResponse {
  ok?: boolean;
  config: ImageGenConfigDto;
  configured: boolean;
  vaultLocked: boolean;
  ready: boolean;
  hasUnpriced: boolean;
  candidateStatuses: ImageGenCandidateStatusDto[];
  todayCount: number;
  limits?: {
    maxCandidates: number;
    timeoutMsMin: number;
    timeoutMsMax: number;
    maxPerTurnMin: number;
    maxPerTurnMax: number;
    maxPerDayMin: number;
    maxPerDayMax: number;
    maxCostCny: number;
    maxPromptChars: number;
    maxNoteChars: number;
  };
  protocols?: ImageGenProtocolSetting[];
  sizes?: string[];
  aspectRatios?: string[];
  qualities?: string[];
}

export interface ImageGenTestResponse {
  ok: boolean;
  modelKey?: string;
  protocol?: string;
  mime?: string;
  bytes?: number;
  latencyMs?: number;
  estimatedCostUsedCny?: number;
  unpriced?: boolean;
  code?: string;
  error?: string;
  message?: string;
  retryAfterMidnightSec?: number;
}

export interface DailyBudgetConfigDto {
  enabled: boolean;
  globalDailyCostCny: number;
  byProviderCny: Record<string, number>;
  includeBackground: boolean;
  unit: 'CNY' | 'USD';
}

export interface DailyBudgetResponse {
  ok?: boolean;
  config: DailyBudgetConfigDto;
  fx: { cnyPerUsd: number };
}

export interface DailyUsageSnapshotDto {
  dateKey: string;
  localDayStartMs: number;
  retryAfterMidnightSec: number;
  totalCostCny: number;
  reservedCostCny: number;
  stickyDebtCostCny: number;
  byProvider: Record<string, { spentCny: number; reservedCny: number; stickyDebtCny: number; limitCny: number }>;
  imageGen: {
    count: number;
    reservedCount: number;
    stickyDebtCount: number;
    maxPerDay: number;
    hasUnpriced: boolean;
  };
  unpricedNote: string;
}
