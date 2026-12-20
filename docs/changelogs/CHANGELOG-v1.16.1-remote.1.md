# CHANGELOG · v1.16.1-remote.1

> 发布日期：2026-12-20 · schema **v14**（不变）· by 知鱼
> 说明：自用远程访问分支（`remote`，工作树 `D:\PodChat-remote`，默认端口 `22303`）合入主线 `main`（`v1.14.0`~`v1.16.1`）。

---

## 一句话

**将主线 `v1.14.0`（归档删除整会话）、`v1.14.1`（卫生与结构插空批）、`v1.15.0`（Google Cloud ADC / OAuth2）、`v1.15.1`（Vertex AI 模型列表修复）、`v1.16.0`（R4a 外部在线心跳）与 `v1.16.1`（R4b 外部 Agent 发图）同步进远程访问分支 `remote`，同时保留 `22303` 默认端口与远程访问模式既有能力。**

---

## 一、合入内容

- 合入 [`CHANGELOG-v1.14.0.md`](./CHANGELOG-v1.14.0.md)：归档文件夹删除整个已归档会话、`deletingChats` 删除态锁与 `brakeEpoch` 保留、群级记忆级联硬删、归档 `0→1` 精确中止、`reflect`/`summarize` 事务复验防 TOCTOU、`/wait` `chat_gone` 早退与前端二次确认。
- 合入 [`CHANGELOG-v1.14.1.md`](./CHANGELOG-v1.14.1.md)：卫生与结构插空批（`AgentsTab` 拆解为子组件与纯函数层、冲突表情组告警筛选与改名、群顶栏「跟随全局」轻徽章、`dto.formatAgentDisplayName` 统一外部 Agent 标注、`RISK-ASSERTIONS` 合并与过时文档清理）。
- 合入 [`CHANGELOG-v1.15.0.md`](./CHANGELOG-v1.15.0.md)：Google Cloud ADC / OAuth2 认证模式（`providers/google-auth.ts` 零新依赖 RS256 JWT / `refresh_token` / 受控 `adc_file`、凭据指纹与代际号防上锁竞态、无环 `providers/config.ts`、`outbound.ts` `'oauth_token'` 代理兼容、非 `api_key` fail-closed 脱敏与前端设置面板）。
- 合入 [`CHANGELOG-v1.15.1.md`](./CHANGELOG-v1.15.1.md)：修复 Vertex AI 端点拉取模型列表 404（`resolveGeminiListModelsBase` 切换 `v1beta1/publishers/<pub>`、翻页上限扩至 10 页并置顶 `gemini-*`）。
- 合入 [`CHANGELOG-v1.16.0.md`](./CHANGELOG-v1.16.0.md)：R4a 外部通道在线心跳（`core/ext-presence.ts` 35s 短租约制 + 5s 巡检与边沿 WS `ext_presence` 广播、`POST /api/ext/heartbeat`、`/wait` 断连语义与前端右侧成员栏绿/灰圆点）。
- 合入 [`CHANGELOG-v1.16.1.md`](./CHANGELOG-v1.16.1.md)：R4b 外部 Agent 发图（`core/ext-media.ts` 单锁原子配额与落库优先防丢图、`initExtMedia()` 启动崩溃恢复、`external.image_enabled` 独立开关与单日硬顶、`POST /api/ext/uploads/image` 5 MiB 截断与魔数硬拒 SVG、带图发送与入场视觉联动、前端发图设置面板）。
- 保留 [`CHANGELOG-v1.12.0-remote.1.md`](./CHANGELOG-v1.12.0-remote.1.md)：远程访问模式（默认端口 `22303`、`PODCHAT_REMOTE_MODE`、`core/remote.ts`、`api/access.ts`、`GET/PUT /api/remote`、`RemoteSection` 与 `accept-remote` 27 项）。
- 顺修独立 worktree 验收兼容：`scripts/accept-v1141-hygiene.mjs` 项 12 读取被 `.gitignore` 排除的 `todo/TODO.md` 前增加 `fs.existsSync` 存在性判断，避免干净克隆或独立 worktree 触发 `ENOENT`。

## 二、验收

- `npm run typecheck` 0 错、`npm run build` 通过、`check-promises` 新增 0、`check-closeout` **14/14 通过**；
- `docs/reference/CONFIG.md` 已重生成（`accept-config-doc` 10/10）；
- 全量并行验收 `node scripts/accept-parallel.mjs` 实测 **156/156 套 / 4920/4920 项全绿**（用时 423.9s，`accept-remote` 27/27、`accept-ext-presence` 13/13、`accept-ext-image` 18/18、`accept-v1141-hygiene` 12/12、`accept-portable` 33/33），`accept-count` **0 漂**；
- 数据库 schema 维持 **v14**。
