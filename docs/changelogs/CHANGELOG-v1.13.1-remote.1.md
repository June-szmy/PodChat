# CHANGELOG · v1.13.1-remote.1

> 发布日期：2026-12-20 · schema **v14**（不变）· by 知鱼
> 说明：自用远程访问分支（`remote`，工作树 `D:\PodChat-remote`，默认端口 `22303`）合入主线 `main`（`v1.13.0` + `v1.13.1`）。

---

## 一句话

**将主线 `v1.13.0`（Gemini / Anthropic 原生 Adapter 等）与 `v1.13.1`（上下文去重与原生合并换行、旧归档段按需拉取、纯表情头像、气泡时间精度）完整同步进远程访问分支 `remote`，同时完整保留 22303 端口与远程访问安全机制。**

---

## 一、合入内容

- 合入 [`CHANGELOG-v1.13.0.md`](./CHANGELOG-v1.13.0.md)：Gemini / Anthropic 原生 Provider Adapter、`openai-compat` `thought_signature` 透传、`cost.ts` 缓存写入扣减修正、原生 VLM 识图、搜索超时与路径前缀报错提示。
- 合入 [`CHANGELOG-v1.13.1.md`](./CHANGELOG-v1.13.1.md)：上下文去重与两轮前缀稳定、原生 Gemini/Anthropic 相邻同 role 保留多块后块前置 `\n\n`、`retry`/`continue` 索引深查、纯表情右侧用户头像与 `me` 刷新、旧归档段按 `?session=&read=0` 按需拉取/向上翻页/WS 隔离与计数统一、聊天气泡时间 `HH:MM:SS` + 悬停 `MM-DD HH:MM:SS`。
- 保留 [`CHANGELOG-v1.12.0-remote.1.md`](./CHANGELOG-v1.12.0-remote.1.md)：远程访问模式（`core/remote.ts`、`api/access.ts`、`GET/PUT /api/remote`、`RemoteSection`、默认端口 `22303`、`accept-remote` 27 项）。

## 二、验收

- `npm run typecheck` 0 错、`npm run build` 成功；
- `docs/reference/CONFIG.md` 已重生成（`accept-config-doc` 10/10）；
- `accept-remote`（27 项）+ `accept-v1131-fixes`（16 项）+ 全量 **151 套 / 4838 项**全绿，`accept-count` 0 漂，`check-promises` 新增 0，`check-closeout` 14/14。
