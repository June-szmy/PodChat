// 共享类型：消息、agent、chat、provider、usage
//
// Created by Zhili
// Executive Produced by June
export type MessageStatus =
  | 'queued'
  | 'streaming'
  | 'done'
  | 'error'
  | 'interrupted'
  | 'aborted';

export type MessageKind =
  | 'text'
  | 'pass'
  | 'image'
  | 'video'
  | 'file'
  | 'tool_call'
  | 'tool_result'
  | 'system_note'
  | 'summary_marker'
  | 'memory_op'
  /**
   * ★ v0.13 表情。（DESIGN 补 §22.7）
   *
   *   `body.text` 存 **label**（如 `[deepseek肯定]`），不是空串 ——
   *   L1 原文窗、导出 md、未读列表的「最后一条」全都直接读 `body.text`，
   *   存空串会在那些地方显示空气泡。
   *   `body.attachments` 里是图（和拖拽发图同一套）。
   */
  | 'sticker';

export type SenderKind = 'user' | 'agent' | 'system';

export interface LoopGuardInfo {
  reason: 'repeat_spoken_with_tools' | 'repeat_identical_tool_calls' | 'dedup_final_text';
  hop: number;
  blocked_tools?: string[];
  repeat_count?: number;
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

export interface Attachment {
  blob: string;
  name?: string;
  mime?: string;
  size?: number;
  extUploadId?: string;
  path?: string;
  image?: boolean;
  video?: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  posterBlob?: string;
  keyframes?: VideoKeyframe[];
}

export interface MessageBody {
  text: string;
  /**
   * ★ v1.8.1（F2/F7）：这条是「子轮提前收束」留下的占位，不是真发言。
   *   清理路径只给**正文为空**的占位打这个标记；正文有半截的（用户点停止）不打。
   *   `visibleMessages` 默认按它把占位从 L1 / 摘要 / 反思里排掉，UI 仍按 aborted 状态显示。
   */
  placeholder?: boolean;
  /**
   * ★ v0.18.2：跨 agent 交接 note（A 发布文件后给同群 agent 的提示）。
   *   `true` = 这条 note 要进 L1（给 agent 看）；普通 `system_note`（分叉标记等）仍然不进。
   */
  handoff?: boolean;
  /**
   * ★ v0.20.0：外部 agent 发言的留痕（只有 `kind='external'` 的 sender 会有）。
   *   `keyId` 是证据：撤销/轮换 key 之后仍能回答「这条是哪把钥匙发的」。
   *   `trigger` 记「这条消息当时要求开轮了吗」，和回执的 reason 对得上。
   */
  external?: { keyId: string; agentId: string; trigger: 'none' | 'round' };
  /** 外部写入的幂等键（§4.4.1）：同 agent + 同 chat 最近 200 条里命中就返回旧消息。 */
  clientMsgId?: string;
  /**
   * ★ v1.17.4（5a）：`path` 只由 agent `send_file` / 长回复兜底落库（虚拟路径 `self/…` `shared/…` `extra/…`）；
   *   用户上传 / 旧消息没有就是没有 —— 不回填、不按 name 猜。
   */
  attachments?: Attachment[];
  /**
   * ★ v1.20.0：AI 生图消息元数据（由 generate_image 工具落库）。
   */
  generated?: {
    modelKey: string;
    providerId: string;
    modelId: string;
    protocol: string;
    prompt: string;
    revisedPrompt?: string;
  };
  /**
   * 图片描述（DESIGN §22，v0.7）。由识图模型看一次写回来，和 `text` 并列。
   * ★ 它**不进 FTS 索引、不进 L2/L3 记忆**：这是模型转述，可信度低于用户原话。
   * 进 L1 原文窗、进摘要输入 —— 那两处是「对话史」，不是「记忆」。
   */
  imageText?: string[];
  /**
   * ★ v1.21.0：视频描述数组（按视频附件序列 `videoIdx` 对齐，与 `imageText` 同口径：进 L1/摘要，不进 FTS 与 L2/L3 长期记忆）。
   */
  videoText?: string[];
  /** ★ v1.21.0：本轮视频理解审计留痕（结构化元数据）。 */
  video?: Record<string, unknown>;
  replyTo?: string | null;
  /**
   * ★ v1.22.6（#9）：归属的父回复消息 ID（绝不复用 replyTo）。
   *   用于将 agent 发文件 / 生图 / 长回复兜底气泡紧跟父回复展示，不动 seq 与 L1 上下文。
   */
  parentMsgId?: string;
  /**
   * ★ v1.22.6（#9）：在父回复下的挂载槽位。
   *   缺省按 'after_tools'；长回复兜底为 'before_tools'，工具产物 send_file / generate_image 为 'after_tools'。
   */
  parentAttachSlot?: 'before_tools' | 'after_tools';
  mentions?: string[];
  reasoning?: string;
  /**
   * ★★ v1.1：一轮里每一跳结束时的**拼接后字符偏移**（UTF-16 code unit）。
   *
   *   一整轮里每一跳说过的话会被拼成一条 `text`（v0.21.17），拼起来是对的 ——
   *   但「发言 → 调工具 → 再发言」在界面上连成一片，看不出中间隔了一次调用。
   *   这里记下每跳在拼接结果里的结束位置，前端 `splitByBreaks()` 按它切段、画间隔线。
   *
   *   ★ 单位必须是 **UTF-16 code unit**（`String.length` 的口径），不是字节也不是码点 ——
   *     前端用 `slice` 切，一个 emoji 占 2 个 code unit，用字节偏移会让含 emoji 的正文全线错位。
   *   ★ 只有真的多段（≥2 处发言）才写；单段不需要切。
   */
  spoken_breaks?: number[];
  /**
   * ★★ v1.2：**每一刀之后调了哪些工具**，给间隔线写人话（「‹调用了 read_file×8…›」）。
   *
   *   ★ **和 `spoken_breaks` 恒等长**：`[i]` 描述的是「第 i 段说完之后、第 i+1 段开始之前」
   *     那一批工具，**按调用顺序、含重复**（「连读 8 次」和「读 1 次」必须能分开）。
   *   ★ 单位是**工具名字符串**，不是次数 —— 次数由前端按名字 group 出来。
   *   ★ 三种值语义不同，前端必须分叉渲染：
   *     · `undefined`（字段整个缺失）= 老消息，不知道当时调了什么 → 老文案「‹接着说要紧的›」
   *     · `[]`            = 新消息但这一跳**工具没执行**（预算用尽）→「‹这一跳没有调成工具›」
   *     · `['read_file', …]` = 调了工具 →「‹调用了 read_file×8、…›」
   *   ★ 门槛与 `spoken_breaks` 一致（≥2 段才写）：没有切点就没有间隔线。
   */
  tools_after_segment?: string[][];
  /**
   * ★★ v0.13.4：这一轮**到底产出了什么**（三态枚举，替代 v0.13.2 的布尔 `noop`）。
   *
   *   为什么布尔不够（千问第八轮第 1 条，我自己造的）：
   *   我在 §27.3 抄下「静默是多 agent 系统里最贵的体验 bug」这条原则，
   *   然后实现写成「没文本就整行不画」—— 于是**故障**和**主动不说**在界面上完全一样。
   *
   *   - `pass`             显式 `[pass]`（agent 自己放弃）→ 淡字「这轮不说话」
   *   - `noop_with_trace`  没文本，但**工具真的干了事** → 可折叠的 trace
   *   - `empty_completion` 没文本、没有成功的副作用（模型返回空 / 工具全失败）→ **可见异常** + 重试入口
   *
   *   ★ 占位行永远保留（usage_json / why / seq 挂上面），删行等于把账和排查线索一起扔。
   *   ★ 旧数据由 `migrateTurnOutcome()` 从 `body.noop` 转过来（见 db/index.ts）。
   */
  turn_outcome?: 'pass' | 'noop_with_trace' | 'empty_completion';
  /**
   * ★ 2026-12-01：群规则 `agent_can_pass=false`，但模型仍回了 `[pass]`。
   *   按 pass 折叠（不重试），留这个痕方便解释「为什么它还是没说话」。
   */
  pass_forced?: boolean;
  /** 人话痕迹：`这轮没说话，但调用了 memory_insert` / `这轮没有产出：模型返回空内容` */
  trace?: string;
  /**
   * ★ v0.15.1：这一次回复**被输出上限截断**了（`finish_reason='length'`）。
   *
   *   起因是实测：小克私聊里连着三次 `write_file` 报「路径为空」。
   *   真因不是它不会调工具，而是这一轮 `tokens_out` 正好撞到供应商的 8192 上限，
   *   tool_call 的 `arguments` JSON 断在半截 → 解析失败 → 降级成空参数 → 报了个误导性的错。
   *   更糟的是**界面上完全看不出来**：截断的回复和正常说完的回复长得一样。
   *
   *   所以只要 `finish_reason` 是 length/max_tokens，就记下来并在气泡上标出来。
   *   ★ `finish` 存供应商原文（不要归一化了就丢证据）。
   */
  truncated?: {
    finish: string;
    tokens_out?: number;
    text_chars?: number;
    /** 这一轮里被截断的那次调用是第几个工具轮（0 = 首轮，没跑过工具） */
    rounds?: number;
    /** 有没有因为截断导致工具参数解析失败（有的话 body.bad_args 也会记） */
    broke_tool_args?: boolean;
  };
  /**
   * ★ v0.15.1：这条回复里有工具调用的**参数不是合法 JSON**（多半是被截断 / 模型吐坏）。
   * 以前这种调用会被静默塞成 `{_raw:...}`，然后工具报「路径为空」这类误导性的错。
   * 现在不执行、直接回模型一条能自救的提示，并在这里留痕。
   */
  bad_args?: { name: string; chars: number }[];
  /**
   * ★★ v0.21.5：**长回复兜底不再改正文**。
   *
   *   以前这里的做法是「把 body.text 换成前 300 字 + 一句（全文 N 字，已存为 path）」，
   *   于是被截断的 360 字成了这条消息的**唯一事实来源**：L1 上下文、摘要、FTS、导出
   *   全都读到它。下一轮模型看到自己「说到一半就停了」，摘要也会把半句话压进 L2 ——
   *   而用户点开文件能看到全文，两边对不上。
   *
   *   现在：`body.text` **永远是全文**，`body.trimmed` 只描述「渲染层该怎么折叠」。
   *   ★ 读路径（上下文/摘要/导出/索引）一律吃全文；只有气泡按这里折。
   */
  trimmed?: {
    /** 全文落盘的位置（`self/replies/…md`），点「打开文件」用 */
    filePath: string;
    /** 全文多少字 */
    chars: number;
    /** 气泡默认显示前多少字 */
    charsKept: number;
  };
  /**
   * ★★ v0.21.5：这一轮失败了 —— 而且要能说清「已经说到哪儿了」。
   *
   *   以前 `status='error'` 只有一句「生成失败」，已吐字的断流和零输出的失败长得一样。
   *   用户看不出「它说到第 1280 字被上游掐了」，也就不知道点恢复划算不划算。
   */
  error?: {
    code: string;
    message: string;
    /** 供应商原文（adapter 抓的前 800 字） */
    detail?: string;
    /**
     * ★★ v0.21.18：**给人看的那句失败说明**（`（生成失败：TIMEOUT …）`）。
     *
     *   以前它被塞进 `body.text`，v0.21.17 的「合并整轮正文」之后就变成正文的一部分 ——
     *   `realProducedText()` 的 `startsWith` 剥不掉（占位句在中间），于是续写会把
     *   自己「写过」的假话贴回 prompt、`chars` 虚高、摘要/FTS/导出跟着脏。
     *   现在正文只放模型真说的话，这句单独存这里。
     */
    note?: string;
    /** 断开时已经产出了多少字（0 = 一个字都没吐） */
    chars?: number;
    /** 是不是「说到一半断的」（chars > 0） */
    partial?: boolean;
  };
  /**
   * v0.14.8 自愈留痕：本轮触发过「工具跑完但只给思考」的催答。
   * 目前只有 `empty_after_tools`（催过一次）。成败看正文有没有出来，别只看这个字段。
   */
  self_healed?: string;
  /** ★ v1.20.3：多跳工具循环防抽风熔断 / 终态重复正文去重留痕 */
  loop_guard?: LoopGuardInfo;
  /**
   * ★ v0.21.5：这条是被「续写」接上的 —— 值是接着写的那条消息 id。
   *   只是时间线上的指针（让人看出两截是同一次发言），不影响任何读路径。
   */
  continued_by?: string;
  /** 工具结果的完整结构化载荷（只有 kind='tool_result' 有；text 只放人话摘要） */
  toolResult?: { name: string; ok: boolean; result: unknown }[];
  /**
   * 这一轮到底给模型塞了什么（DESIGN §8.7「它为什么这么说」）。
   * 只挂在本轮最后一条发言消息上；debug 面板和气泡里的「为什么」都读它。
   */
  why?: WhyInjected;
}

/** 单条被注入的记忆 + 它的分数分解（recency/importance/relevance 三项 + 融合分） */
export interface InjectedMemory {
  id: string;
  text: string;
  tier: string;
  score: number;
  recency?: number;
  importance?: number;
  relevance?: number;
  /** 召回路径：fts（关键词）/ like（2 字兜底）/ tag（标签命中）/ both（多路印证） */
  via?: 'fts' | 'like' | 'both' | 'tag';
}

/** 「它为什么这么说」的快照（DESIGN §8.7）。字段名对齐 debug 面板，前端直接画。 */
export interface WhyInjected {
  at: number;
  sessionId: string;
  /** 3S 各段实际占的 token */
  segments: { name: string; tokens: number; items?: number; dropped?: number }[];
  budget: { total: number; used: number; ratio: number };
  /** 检索段注入了哪几条记忆（含分数分解） */
  memories: InjectedMemory[];
  /**
   * ★★ v0.13.4（千问第八轮第 5 条）：这一轮表情清单的 epoch 快照。
   *
   *   要回答「**为什么这轮它没用那张表情**」，光有「静态段里有没有那一行」不够 ——
   *   那一行是 30 条里挑出来的，没有 seq / 指纹 / 构成，事后只能靠猜。
   *   零成本：拼 prompt 的时候本来就知道，只是以前没记。
   */
  epoch?: import('./stickerwindow.js').StickerEpochSnapshot | null;
  /** 三层各自的用量（DESIGN §8.7 的三层用量条） */
  tiers: {
    /** L1 原文窗：几条、多少 token */
    l1: { messages: number; tokens: number };
    /** L2 摘要：多少字、多少 token */
    l2: { chars: number; tokens: number };
    /** L3 core 四块：每块多少字 / 上限 */
    l3: { block: string; chars: number; limit: number }[];
    /** L2 archival 总条数与命中数 */
    archival: { total: number; injected: number };
  };
}

export interface Usage {
  model?: string;
  tokens_in?: number;
  tokens_out?: number;
  cached?: number;
  tokens_cache_write?: number;
  latency_ms?: number;
  cost?: number;
  /** gate 调用也记账（DESIGN §7.2 a） */
  kind?: 'turn' | 'gate' | 'summary';
}

export interface MessageRow {
  id: string;
  chat_id: string;
  session_id: string;
  seq: number;
  sender_kind: SenderKind;
  sender_id: string | null;
  kind: MessageKind;
  status: MessageStatus;
  attempt_idx: number;
  round_token: string | null;
  body_json: string;
  usage_json: string | null;
  created_at: number; completed_at: number | null; // v15：agent 终态完成时刻；旧行 / 未完成 = NULL，展示回退 created_at
  deleted: number;
  /** ★ v0.10.1（schema v7）：抽签元数据，只挂在 user 消息上 */
  pick_json: string | null;
  pick_reason: string | null;
}

/** 抽签元数据（可复现、可解释 —— 千问第五轮评审的核心诉求） */
export interface PickMeta {
  /** 本轮的随机种子（同一 seed + 同一池子 = 同一结果） */
  seed: number;
  /** 这一轮实际抽中的人 */
  speakers: string[];
  /** 有效 @（用户点名的） */
  mentioned: string[];
  /** @ 了但叫不到的 */
  invalidMentions: { token: string; reason: 'not_member' | 'disabled' | 'external' }[];
  /** 命中了 @all */
  mentionAll: boolean;
  /** 被 max_speakers_per_round 截掉的 */
  truncated: string[];
  /** 候选池（抽签前的完整候选集，按 id） */
  pool: string[];
  /**
   * ★ v1.17.3（#6）：本轮自动池首槽避让所参考的上一位真正交付的 hosted 发言者。
   *   无历史 / 不传时没有这个键（可选字段，不需 schema 迁移）。
   */
  lastSpeakerId?: string;
  /** ★ v1.17.3（#6）：唯一合格候选就是上一位交付者，首槽避让回退旧逻辑（true 才出现） */
  lastSpeakerFallback?: boolean;
  /** 被判冷却排除的 */
  cooling: string[];
  /** 窗口口径：最近 N 条消息里说过话的不进池 */
  poolWindow: number;
  poolSize: number;
  poolMode: 'once' | 'merge';
  mentionMode: 'exclusive' | 'plus';
  gateMode: 'off' | 'local' | 'llm';
  maxAutoTurns: number;
  maxAgentChain: number;
  maxSpeakers: number;
  /** 这一轮预计的上界调用数（见 orchestrator.estimateMaxCalls） */
  estCallsUpper: number;
  /** 打开的临时策略（如用户点了「这轮别抽人」） */
  tempPolicy?: { noPool?: boolean };
  /**
   * ★★ v1.3.0：这一轮的 pick_json **挂在哪条消息上、为什么**。
   *
   *   踩过的坑：`/round` 路径会把「这个外部 agent 最近一条消息」当作 source 来记账
   *   （`ext.ts` 的 `lastAgentMessage`），于是那条**早就发过的普通消息**身上会多出一份
   *   `pick_json` —— 排查时看着像「这条消息开了轮」，实际它只是被借去当证据。
   *
   *   实测反例：12-03 群 `794B7Y` 的 seq=11（一条 `trigger:'none'` 的外部消息）
   *   就被挂上了 `pick_reason:"pooled"`，而它并没有开轮。
   *
   *   现在多一个标记，一眼能分清：
   *     · `user`            —— 真人发消息开的一轮（pick 挂在用户消息上）
   *     · `external_round`  —— 外部 agent 调 `/round`，**借**了它最近那条消息当 source
   */
  via?: 'user' | 'external_round';
}

export interface Message extends Omit<MessageRow, 'body_json' | 'usage_json'> {
  body: MessageBody;
  usage: Usage | null;
}

export interface Agent {
  id: string;
  name: string;
  handle: string | null;
  avatar_blob: string | null;
  avatar_thumb_blob: string | null;
  avatar_focus: string | null;
  accent_color: string | null;
  persona: string;
  persona_extra_json: string | null;
  /**
   * ★ v0.20.0：`external` = 在 PodChat 外面运行的 agent（自带模型，靠 HTTP key 接入）。
   *   它没有 provider/model，永远不进发言池；`isSpeakingAgent()` 已经把它排除。
   */
  kind: 'hosted' | 'external';
  provider_id: string | null;
  model_id: string | null;
  params_json: string | null;
  memory_policy_json: string | null;
  speak_weight: number;
  last_spoke_at: number | null;
  enabled: number;
  created_at: number | null;
}

export interface ChatRules {
  speak_policy?: 'mention' | 'pooled';  mention_mode?: 'exclusive' | 'plus';
  pool_window?: number;
  pool_size?: number;
  /**
   * ★★ 2026-11-26：**`refill` 这一档已删**（六月当天拍板）。
   *
   *   它从加进来那天起就是死代码——池空要放宽窗口那件事，`:304` 的 LRU 补齐早就代劳了，
   *   两个模式跑出来是同一份结果。删掉之后 `pool_mode` 只剩两档：
   *     once  —— 池空即本轮结束（默认）
   *     merge —— 窗口内已发言者降权 0.3 仍可回池
   *
   *   ★ 老库里还有 `refill` 这个值（实测 2 个群）。**归一化在解析层做**：
   *     `parseRules` 拿到的 raw JSON 是 `unknown`，可以看见 `'refill'` 并改写成 `'once'` + 打 WARN。
   *     类型上收窄成两档，是为了让「新代码写回 `refill`」在编译期就过不去。
   */
  pool_mode?: 'once' | 'merge';
  agent_can_pass?: boolean;
  gate_mode?: 'off' | 'local' | 'llm';
  /**
   * ★ 2026-12-01：自动摘要三态。
   *   `inherit` = 跟随全局 `settings['memory.summary_auto']`（默认）
   *   `on` / `off` = 本会话强制开 / 关
   *   ★ 只影响「自动触发」；手动「立即摘要」仍然可用。
   */
  summary_mode?: 'inherit' | 'on' | 'off';
  /**
   * ★ 2026-12-01：群规则来源。
   *   `inherit` = 策略字段跟随 `settings['chat_rules.global']`（新群默认）
   *   `custom`  = 本群独立配置（存量群默认，行为不变）
   *   ★ 刹车 `safe_mode*` / 模型档 `model_tier` / 摘要 `summary_mode` 永远单群，不跟全局。
   */
  rules_mode?: 'inherit' | 'custom';
  /**
   * ★ v0.5.4 删掉了 `relevance_gate`。
   *   它原来是个「配了不生效」的下拉（字段、默认值、设置页都有，抽人逻辑里没人读）。
   *   与其留着让人以为能调，不如拿掉——`gate_mode='llm'` 已经覆盖了「问 agent 想不想说」
   *   这件事，再做个外部相关性打分是同一条路的第二个收费站，还更贵。
   *
   *   老库的 rules_json 里如果还有这个键，解析时会被忽略（parseRules 用展开合并，多余键不报错）。
   */
  min_speakers?: number;
  max_speakers_per_round?: number;
  /**
   * ★★ 2026-11-26 新增：**每人每轮最多说几次**（默认 1 = 现状）。
   *
   *   它管的是和 `pool_mode` **正交的另一条轴**：
   *     pool_mode  —— 窗口内说过话的人还能不能进池
   *     本字段      —— 一轮里同一个人最多被抽中几次
   *
   *   以前 `spokenThisRound` 是硬过滤（一人一轮只能说一次），于是
   *   3 人群第 3 波必然空池散场，`max_agent_chain` / `poolBudget` 配再大也跑不满。
   *   调到 2 就能让说过的人回池，最多再说一遍。
   *
   *   ★ 被点名的人**不受它限制**（用户点名就是一次，点名优先于所有刹车）。
   */
  max_speaks_per_agent?: number;
  max_agent_chain?: number;
  maxAutoTurns?: number;
  poolBudget?: number;
  round_seed?: number;
  /** 自动接力总开关（关掉 = 一轮跑完就等用户，DESIGN §7.5） */
  auto_continue?: boolean;
  /**
   * 冷却：同一 agent 在 cooldown_seconds 内最多 cooldown_max 条。
   * ★ 只对「自动接力」生效，用户直接 @ / 私聊不设限——否则用户连问三句会被自己设的刹车堵死。
   */
  cooldown_seconds?: number;
  cooldown_max?: number;
  /**
   * 冷却作用范围：
   *   continue（默认）—— 只拦「自动接力」抽出来的人。用户自己发一句永远有人回（回答「这破玩意坏了？」）。
   *   all            —— 连用户消息这一轮也拦（DESIGN §7.5 的字面口径，追求「30s 内同一人最多 2 条」的最严格实现）。
   * ★ 这是对 DESIGN 的一处收窄，理由写在 docs/design/DESIGN-落地差异.md。
   */
  cooldown_scope?: 'continue' | 'all';
  /** 预算闸：本 session 累计 token 超过它就降级 exclusive（0 = 关） */
  budget_max_tokens?: number;
  /** 预算闸（金额）：usage.cost 累计超过它就降级（0 = 关；没配价格时恒为 0，不生效） */
  budget_max_cost?: number;
  /**
   * ★ v0.12 刹车总开关。
   *
   *   开 = **所有 agent 立刻闭嘴**（不抽人、不接龙、@ 也不回）。用户消息照常存。
   *   语义是「停了就是停了」，不做「只停接龙但保留 @」这种中间档 ——
   *   事故现场要的是一个按钮，不是一张选项表。
   *
   *   ★ 设计取舍写在 `core/safe.ts` 文件头：选**持久化**而不是内存态，
   *     因为「重启后刹车失效」比「忘了关」严重得多。
   */
  safe_mode?: boolean;
  /** 自动恢复时间戳（ms）。null = 不自动恢复（默认），只有手动解除 */
  safe_mode_until?: number | null;
  /** 为什么按的刹车（排查用，可选） */
  safe_mode_reason?: string;
  /** 什么时候按的（排查用） */
  safe_mode_at?: number | null;
  /**
   * ★ v0.19 模型档位：这个房间用主档还是省电档。
   *   缺省 = primary（不记 fallback，这是正常态）；非法值读时回落 primary + `bad_tier`。
   *   省电档本身存在 settings.llm.alt_models[agentId]，房间只选「用哪一档」。
   */
  model_tier?: 'primary' | 'alt';
  /**
   * ★★ v1.1：本群是否允许外部 agent 做辅助管理（`stats` / `note`）。
   *   ★ 默认 `false`；生效条件是 **全局 `external.allow_admin` ∧ 这个字段**。
   *   ★ 必须在 `DEFAULT_RULES` 白名单里，否则存进去会被 `parseRules` 丢掉。
   */
  external_admin?: boolean;
}

export interface Chat {
  id: string;
  kind: 'dm' | 'group';
  title: string | null;
  avatar_blob: string | null;
  avatar_thumb_blob: string | null;
  rules_json: string | null;
  shared_memory_json: string | null;
  pinned_json: string | null;
  archived: number;
  created_at: number | null;
  updated_at: number | null;
  /**
   * ★ v1.7：谁建的（外部 agent 的 id）。NULL = 不是外部建的（内部建的 / 存量）。
   *   agent 被删后**不级联清**，UI 查不到名字时显示「已删除的外部 agent」。
   */
  created_by?: string | null;
}

/**
 * 左栏预览：每个 chat 最后一条**可见**消息。
 *
 * ★ 2026-12-01（六月报的「不是活跃窗口看不到最近消息」）：
 *   以前左栏只拿当前会话的 `messages` 算预览，别的 chat 没有数据，
 *   一直显示成员数/空白。现在服务端随 Chat DTO 下发这一条。
 */
export interface LastMessagePreview {
  id: string;
  seq: number;
  sender_kind: 'user' | 'agent' | 'system';
  sender_id: string | null;
  kind: MessageKind;
  /** 已经截到 120 字；空文本按附件兜底成 `[图片]` / `[文件] 名字` */
  text: string;
  at: number;
}

export interface Session {
  id: string;
  chat_id: string;
  title: string;
  status: 'active' | 'archived';
  started_at: number | null;
  ended_at: number | null;
  summary: string | null;
  summary_until_seq: number | null;
  forked_from: string | null;
  stats_json: string | null;
}

export interface ProviderRow {
  id: string;
  label: string;
  kind: string;
  base_url: string;
  api_key_enc: Uint8Array | null;
  key_dek_enc: Uint8Array | null;
  extra_json: string | null;
  created_at: number | null;
  updated_at: number | null;
}

export interface ProviderSafe extends Omit<ProviderRow, 'api_key_enc' | 'key_dek_enc'> {
  has_key: boolean;
  api_key_masked: string | null;
}

export const DEFAULT_RULES: Required<ChatRules> = {
  speak_policy: 'mention',
  mention_mode: 'exclusive',
  pool_window: 10,
  pool_size: 2,
  pool_mode: 'once',
  agent_can_pass: true,
  gate_mode: 'llm',
  summary_mode: 'inherit',
  rules_mode: 'custom',
  min_speakers: 0,
  max_speakers_per_round: 5,
  /** ★ 2026-11-26：默认 1 = 和以前完全一样（每人一轮只说一次），不改变任何现有群的行为 */
  max_speaks_per_agent: 1,
  max_agent_chain: 2,
  maxAutoTurns: 6,
  poolBudget: 3,
  round_seed: 0,
  auto_continue: true,
  cooldown_seconds: 30,
  cooldown_max: 2,
  cooldown_scope: 'continue',
  budget_max_tokens: 0,
  budget_max_cost: 0,
  // ★ v0.12 刹车总开关：默认关。★ 一定要在 DEFAULT_RULES 里，否则 parseRules 会把它当未知键丢掉
  safe_mode: false,
  safe_mode_until: null,
  safe_mode_reason: '',
  safe_mode_at: null,
  // ★ v0.19：默认主档。也要在 DEFAULT_RULES 里，否则 parseRules 会把 model_tier 当未知键丢掉
  model_tier: 'primary',
  /**
   * ★★ v1.1：本群是否允许外部 agent 做**辅助管理**（`stats` 读统计 / `note` 写笔记）。
   *
   *   ★ 默认 **false**：新群不给，得显式开。
   *   ★ 生效条件是 **全局 `external.allow_admin` ∧ 这个字段** —— 两级都为真才放行。
   *     只给全局开关的话「这个群不想让外部 agent 写笔记」没法单独关；
   *     只给群级开关的话，出事了没有一个总闸能一次全关。
   *   ★ **必须**在 `DEFAULT_RULES` 里：`parseRules` 的白名单是 `Object.keys(DEFAULT_RULES)`，
   *     不在这里的键存进去就被丢掉（v0.19 的 `model_tier` 踩过同一个坑）。
   *   ★ L2（开轮）**不受**它影响 —— 开轮有自己的三道闸（冷却/配额/刹车）。
   */
  external_admin: false,
};

/** WS 事件（DESIGN §12.2）★ msg 一律是 DTO（camelCase），和 REST 同一份映射 */
export type WsEvent =
  | { t: 'message'; chatId: string; msg: import('./dto.js').MessageDto }
  /**
   * ★ v0.21.4：`deleted: 1` = 这条被撤回了。
   *   以前撤回也推 `message_status`，但 status 还是 `done` —— 前端只认 status，
   *   于是别的窗口里完全看不出撤回（要刷新才会整条消失）。撤回是**事件**，得单独标出来。
   */
  | { t: 'message_status'; chatId: string; msgId: string; status: MessageStatus; reason?: string; deleted?: number }
  | { t: 'stream'; chatId: string; msgId: string; delta: string; channel?: 'text' | 'reasoning' }
  | { t: 'stream_end'; chatId: string; msgId: string; usage: Usage | null }
  | { t: 'queue'; chatId: string; items: { msgId: string; agentId: string; state: string }[] }
  | { t: 'typing'; chatId: string; agentId: string; on: boolean }
  | { t: 'presence'; agentId: string; state: 'thinking' | 'queued' | 'idle' | 'error' }
  | { t: 'memory_op'; agentId: string; op: string; layer: string; brief: string }
  | { t: 'turn_end'; chatId: string; reason: string }
  | { t: 'turn_continue'; chatId: string; round: number; speakers: string[]; chain: number }
  | { t: 'unread'; chatId: string; count: number }
  | { t: 'chats_changed'; chatId?: string }
  /**
   * ★ v0.22：表情库变了（增 / 改 / 删）。
   *
   *   正文里的 `[标签]` 是**前端**按映射表渲染成图的 —— 别的标签页 / 第二个窗口
   *   如果只在启动时拉一次表，改完表情它会一直按旧表渲（图换不了、改名也不生效）。
   *   所以增删改之后广播一条，客户端重拉。
   */
  | { t: 'stickers_changed' }
  | { t: 'message_updated'; chatId: string; msg: import('./dto.js').MessageDto }
  | { t: 'session_changed'; chatId: string; sessionId: string; action: 'created' | 'forked' | 'archived' | 'unarchived' | 'reflected' | 'deleted' }
  | { t: 'agents_changed' }
  /** ★ v0.12 刹车总开关：所有人立刻点亮/熄灭红按钮，不等轮询 */
  | { t: 'safe_mode'; chatId: string; on: boolean }
  | { t: 'lock'; locked: boolean }
  | { t: 'ext_presence'; agentId: string; online: boolean; lastSeenAt: number | null };
