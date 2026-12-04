# CHANGELOG v0.21.3 —— 气泡不再假「识图中…」

> 日期：2026-11-23
> 前置：v0.21.2
> 验收：`accept-vision-modes` 53 → **57 项**；全量 **64 套 / 2058 项**。
> schema 不变（v10）。

## 症状（六月报的）

识图切到「agent 自己看」之后，**自己发的图**一直挂着「识图中… 【重试】」，像卡住。
但 agent 回话里明明说「能看到」，说明识图是正常的。

## 根因

`MessageBubble.tsx` 的 `VisionNotes` 只判一件事：**这条消息有没有 `body.imageText`**。

- `vlm` / `both` 档：发图后会跑 VLM，描述写回 `imageText` → 有描述 → 正常。
- `self` / `off` 档：**本来就不产描述**（self 是靠原图直传，off 是谁都不看）
  → `imageText` 永远是空 → `pending = true` → 永远显示「识图中…」+「重试」。

这不是后端卡住，是**前端把「没有描述」当成了「还在识别」**。

## 修法

1. 新增 `apps/web/src/lib/visionState.ts`：
   - `currentVisionMode()` 缓存当前档位（一次请求，失败返回 null）；
   - `modeProducesDescriptions(mode)`：`vlm`/`both` → true，`self`/`off` → false，**不知道 → true**（宁可多显示）。
2. `VisionNotes` 改按档位判：
   - 不产描述的档 + 没有描述 → **整块不画**（不是卡住，是设计）；
   - 例外：消息自己带 `body.vision`（说明这轮真跑过识图）→ 按老行为显示，别吞掉真正的「识别中」。
3. 设置页切档后调 `invalidateVisionMode(mode)` —— 否则气泡还按旧档显示。

## 验收（新增 4 项）

| # | 断言 |
|---|---|
| 1 | 气泡接入了 `modeProducesDescriptions`（源码断言） |
| 2 | 不产描述的档不再画「识图中…」（`expectsDesc` + 提前 return） |
| 3 | 纯函数：`vlm`/`both` 会产描述，`self`/`off` 不会 |
| 4 | 设置页切档后作废缓存 |

## 遗留

- 这是**前端显示**的修正，后端行为一点没变：self 档的图仍然只活在「发图那轮 + 紧接一轮」。
- 「重试」按钮在 self/off 档现在是不可见的（因为整块不画）。真要重跑识图，得去设置里切回 `vlm`。
  这是有意的——self 档给「重试识图」按钮会让人误以为它在等描述。
