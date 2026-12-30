# v1.22.3 排障评审：Gemini 多模态工具 400 与发图发视频上限调优 · 多 agent 评审

- 群：v1.22.3 排障评审：Gemini 多模态工具 400 与发图发视频上限调优（`01MB3G2VVC477ZAX1PWSENHNK0`）
- 成员：小嘎（`@glm`）/ 小白（`@GPT`）/ 小咪（`@kimi`）
- 轮次：1（排障线首轮即充分暴露全部关键风险并达成拍板共识）
- 材料：`data/files/shared/review-20261230-media-tool-400/PLAN.md`
- 整理：by 知鱼 · 2026-12-30 20:53

## 采纳表

| # | 意见 | 来源 | 结论（收/半收/不收/待拍板） | 处理与理由 |
|---|---|---|---|---|
| 1 | `mediaParts` 只挂内存不落库，担心 `windowTurns > 1` 跨轮重发丢图 | 小嘎 | 半收（澄清边界） | 既有 `combinedMediaParts` 本身就仅活当轮不落库，`windowTurns > 1` 是从 DB 原用户消息附件重装，已在 §2.1 明确写清 |
| 2 | 仅靠模型名正则判 `functionResponse.parts` 会漏中转改名 2.x；需补 `Unknown name "parts"` 400 单次降级重试 | 小嘎 / 小咪 | 收 | 已在 §2.1 与 §5 (`G-M2b`) 新增单调开关 `geminiFunctionResponsePartsDisabled`，遇 `Unknown name "parts"` 类 400 自动剥离 `parts` 并改写回执重发模型请求 1 次（不重跑工具） |
| 3 | D1 降级不发媒体时若回执仍写“已附图”，模型会编图幻觉，须同步改写回执语义 | 小白 / 小咪 | 收 | 已在 §2.1 与 D1 明确：降级时同步覆写 `functionResponse.response.result` 为「未附带媒体，请勿臆测画面内容」 |
| 4 | 仅改 `gemini.ts` 不合并连续 `user` turn（不加 `mediaParts`）是否更简 | 小嘎 / 小白 / 小咪 | 不收 | Gemini/Vertex AI 严格要求 `user/model` 交替（`gemini.ts:363` 合并循环原本就是为此而设），且 Google 官方 `streamGenerateContent` schema 明确将多模态工具响应定义在 `FunctionResponse.parts`，走官方规范最稳 |
| 5 | 禁止把普通用户消息并进 `functionResponse.response`，只允许循环内系统催答走专用分支 | 小白 / 小咪 | 收 | 已在 §2.1 收紧：仅用于单轮工具循环内无 `assistant` 过渡的系统催答/预算提示，写入 `system_notice` 且不篡改原 `response.result` |
| 6 | 大视频编码前必须先按原始字节估算整包预算防 OOM，D2 硬保护顶建议从 256 MiB 收到 160 MiB | 小白 / 小咪 | 收 | 已在 §2.2 与 D2 收紧为 `HARD_INLINE_VIDEO_BASE64_CAP = 160 MiB`（仍可容纳单段 `100 MiB` 视频 base64 后的 `133.3 MiB`），且编码前先按 `base64BytesOf(rawSize)` 预判 |
| 7 | D3 首跳 `video_inline` 遇 413/payload 400 退关键帧重试仅限明确体积错误签名，且只重发模型请求一次、绝不重跑工具 | 小嘎 / 小白 / 小咪 | 收 | 已在 §2.2 与 §5 (`V-N6`) 固化该两条硬约束 |
| 8 | D4 外部 Agent 发图维持独立 5 MiB 防刷盘（三方全票选 B），仅放宽人类聊图 / 共享区 / 生图至 25 MiB | 小嘎 / 小白 / 小咪 | 收 | 已在 §2.4、D4 与 §5 (`I-N1`) 改为默认拆出 `MAX_AVATAR_BYTES = 5 MiB` 与 `EXT_MAX_IMAGE_BYTES = 5 MiB`，且零破坏 `accept-ext-image.mjs` 18 项契约 |
| 9 | 上线前必须拿真实 Vertex AI / Gemini 端点活体核对“模型真看到画面内容”，不能只看假端点 HTTP 200 | 小白 / 小咪 | 收 | 已在 §6 标为交付前必做活体手测项（本机 `@gemini` / `gemini-4-neon` 已就绪） |
| 10 | 32 帧上传前可按单视频总预算提示/抽疏，避免传完 32 帧才被 64 MiB 共享墙抽疏 | 小白 / 小咪 | 半收 | `keyframeCount` 默认仍为 6、单帧默认 256 KiB（32 帧默认仅 ~8 MiB 远低于 64 MiB），先在 UI 提示文案说明高帧数耗时与共享墙关系，不增加额外抽帧复杂度 |

## 待六月拍板

- **D1**：旧版 `gemini-1.*`/`2.*` 与中转改名 400 回退——默认 **A+自愈**（不发 `parts`、同步改写回执防编图、遇 `Unknown name "parts"` 400 单次剥离重试）。
- **D2**：单轮内联视频 base64 硬保护顶——默认 **`160 MiB` base64**（约 120 MiB 原视频总计，含单段 100 MiB 视频）。
- **D3**：大内联视频遇明确 413 / payload size 400——默认 **A**（剥离 `video_inline` 退关键帧重发模型请求 1 次，不重跑工具）。
- **D4**：头像与外部 Agent 发图上限——默认 **B**（头像与外部发图均维持独立 `5 MiB`，人类聊图 / 共享区 / 生图放宽到 `25 MiB`）。

## 我的判断

三方评审抓到的「2.x 降级若不改回执文本会导致模型编图」「中转改名模型需靠 400 自愈而不是赌正则」「D2 从 256 MiB 收紧到 160 MiB 防 Node 双份内存峰值」「D4 外部发图独立保留 5 MiB 防刷盘且零破契约」以及「活体验证不仅看 200 要看模型真读懂图」全部切中要害，已悉数吸收进 PLAN。唯一不采纳的是“直接发连续两个 `user` turn 替代 `FunctionResponse.parts`”，因为 Gemini/Vertex AI 本身严格校验 turn 交替，走官方 `FunctionResponse.parts` 才是长期稳妥方案。
