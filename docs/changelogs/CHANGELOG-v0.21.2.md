# CHANGELOG v0.21.2 —— `max_tokens` 超限自动降档

> 日期：2026-11-23
> 前置：v0.21.1（见 `CHANGELOG-v0.21.1.md`）
> 验收：新增 `accept-max-tokens` 10 项；全量 **64 套 / 2054 项**。
> schema 不变（仍是 v10）。

这个 bug 是六月拿图去测「agent 自己看」时撞出来的：气泡上写着
「生成失败：HTTP provider 返回 400」，识图那行写「1 张未带 · 被拒（HTTP 400）」——
看起来像是图片格式不对，其实跟图片**一点关系都没有**。

---

## 真因

`agents.params_json` 默认 `max_tokens = 524288`，原样发给供应商。
DeepSeek 的上限是 **393216**，超了直接 400：

```
Invalid max_tokens value, the valid range of max_tokens is [1, 393216]
```

实测（直连 DeepSeek，五组对照）：

| 请求 | 结果 |
|---|---|
| 纯文本 + `max_tokens=524288` | **400**（同一个错） |
| 图片 + `max_tokens=524288` | **400** |
| 图片 + `max_tokens=8192` | 200，正常描述出了画面 |
| 图片 + `max_tokens=65536` | 200，正常 |
| 图片 + 流式 + tools + 多轮历史（PodChat 真实形状） | 200 |

所以：**所有超过 393216 的请求都 400**，不管带不带图。
文字聊天为什么「一直好着」—— 因为它是同样的 400，只是用户没往那些消息上看。
带图测试把它逼到台面上了。

## 为什么以前查不出来

1. adapter 抓了供应商原文放进 `ProviderError.detail`（800 字），
   但 `turn.ts` 只把 `code + message` 写进气泡和 `body.error` ——
   **detail 被丢了**，用户永远只看到「provider 返回 400」。
2. 400 落在「去图重试」的白名单里（`[400,413,415,422]`），
   于是它先按「图片被拒」处理：去掉图重试一次，还是 400，才落 error。
   气泡上那行「1 张未带 · 被拒」就是这条路的痕迹 —— **误导性极强**。

## 修法

1. **`parseMaxTokensLimit()`**（`providers/openai.ts`）：
   从错误体里抠 `valid range of max_tokens is [1, N]` 的 N，塞进 `ProviderError.maxTokensLimit`。
2. **turn 层自动降档**：抓到 `maxTokensLimit` 且当前 `max_tokens > N` → 降到 N **重试一次**。
   只降一次，不循环；再错就按普通错误落库。
3. **错误详情不再被吞**：`ProviderError.detail` 进 `body.error.detail`（完整 800 字），
   气泡尾注也带前 300 字。
4. 降档不是「偷偷降级」：`markTurn` 留痕（`max_tokens too large -> downgrade`），
   开 `PODCHAT_DEBUG_TIMING=1` 能看到。

## 验收（`accept-max-tokens`，10 项）

假端点对 `max_tokens > 4096` 回 400 + 那句原文，然后断言：

| # | 断言 |
|---|---|
| 1 | 第一次请求带的是 524288（原样发，不自作主张） |
| 2 | **被 400 之后自动降到上限重试**（第二次是 4096） |
| 3 | 降档后真的拿到回复 |
| 4 | **只降一次**（`calls.length === 2`，没有循环） |
| 5 | 降档不改变图片判定（这轮无图，`hasImage=false` 两次） |
| 6 | 消息上没有残留 `truncated` / `bad_args` |
| ... | 另含建 provider / agent / 私聊 / 假端点启动等配套断言 |

live 复验：改完后在 2333 上给知理发一张图，回复「唔……一整张纯色，偏珊瑚粉，算是浅橘红这种。」，
`body.vision.images=1`、`usage.tokens_in=4046`，无 400。

## 遗留

- **没有做「按供应商配置 `max_output_tokens` 表」**（TODO 里那条老账）：
  现在的做法是「撞到 400 再降」——能用，但第一次请求白烧。
  真要做成表，得有人维护每家上限；不知道的留空、走「撞了再说」。
- 默认值仍是 524288。要不要改成「取供应商上限的 min」取决于上一条；v1 先不动。
