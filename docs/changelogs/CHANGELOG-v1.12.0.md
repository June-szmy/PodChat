# CHANGELOG · v1.12.0

> 发布日期：2026-12-18 · schema **v14**（不变）· by 知理
> 设计定稿：[`docs/design/20261218/DESIGN-20261218-r3b-proxy-config-draft.md`](../design/20261218/DESIGN-20261218-r3b-proxy-config-draft.md)（v2.1）
> 评审存档：[`docs/reviews/20261218/REVIEW-20261218-r3b-proxy-config.md`](../reviews/20261218/REVIEW-20261218-r3b-proxy-config.md)

---

## 一句话

**R3b 出站代理配置**：把 R3a 的 Layer 4 resolver 接到 `settings` 落库的全局 / 按 provider 代理策略，用户名密码走现有信封加密；保存后换 snapshot、清代理缓存，下一次解析（含在途请求的下一跳）生效，不重启。

---

## 一、核心改动

### 1. 策略与凭据落点（零 DDL，schema v14）

- 非敏策略：`settings.value_plain` 的 `outbound.proxy` 一条 JSON（`v: 1`、`global`、`providers`）。`mode ∈ inherit / direct / proxy`；`proxy` 地址规范化后只接受 `http:` / `https:`，URL 带 userinfo 直接拒绝。
- 凭据：`settings.value_enc` 成对键 `outbound.proxy.auth.global` / `.dek` 与 `outbound.proxy.auth.provider.<id>` / `.dek`；AAD 为 `outbound.proxy:auth:global` / `outbound.proxy:auth:provider:<id>`，明文是 `{username,password}`。公开接口只回 `hasAuth`，不回用户名、密码、密文或掩码。
- 坏 JSON / 未知 `v` / 无效条目读时归为 `inherit` 并打一次 WARN；缺半行凭据按未配置处理并打 WARN。

### 2. Layer 4 路由优先级

`Layer 3 PODCHAT_PROXY_DISABLE` > `Layer 2 回环 / forceDirect` > provider `direct/proxy` > 无覆盖的 Ollama 返 `inherit`（走 Layer 5 的 `ollama_default` 直连） > 全局 DB `direct/proxy` > 其余 `inherit` → Layer 5 Env。`OutboundRouteInput`、5 层顺序、SSRF 棘轮、跨 origin 剥头与脱敏契约均未改。

### 3. 热生效与连接池

- `core/proxy-config.ts` 安装唯一稳定 resolver，每次调用读模块内 current snapshot；保存成功后 `swapProxySnapshot()` → `resetOutboundProxyAgents()` → `clearUtilityCircuits()`。不冻结请求级策略，在途请求的下一跳也读新配置；当前已发出的跳由 graceful close 收完。
- `activeProxy` 单槽改成 `Map<proxyUrl, CachedProxyAgent>`，LRU 上限 16；保存/上锁清空代理缓存。只读统计 `getOutboundProxyAgentStats()` 仅在 `PODCHAT_TEST==='1'` 返回数值，不含 URL/凭据。
- 新增 `PROXY_AUTH_LOCKED`（`retryable:false`）：有凭据且 vault 锁着时抛出，不静默直连、不回退 Env；无凭据代理在锁态照用；锁态写/清凭据返回 423。

### 4. 凭据生命周期

- `saveGlobalProxyConfig` / `saveProviderProxyConfig` 的「读 JSON → 改 scope → 写回 → 写/删两行凭据」整段包在 `BEGIN IMMEDIATE`；失败整体回滚。
- `changePassphraseLocked` 追加重包所有代理凭据 `.dek`（跳过缺半行并 WARN），`rewrapped` 计数含 provider 与代理 scope；每条新 DEK 立刻用新 KEK 回读验证，失败回滚。
- `backupDb()` 在备份副本 `DELETE FROM settings WHERE key LIKE 'outbound.proxy.auth.%'` 整行；`DELETE /api/providers/:id` 与清该 provider 的覆盖、凭据同一事务。
- `vault.lock()` 与 `main.ts` 空闲自动锁清空代理缓存；`DELETE` provider 后刷新 snapshot 并清 utility 熔断。

### 5. HTTP API 与界面

- 新增 3 条路由：`GET/PUT /api/proxy-config`、`PUT /api/providers/:id/proxy`（routes snapshot 144 → 147）。
- `设置 → 安全` 底部加「出站代理」：模式三选、地址、NO_PROXY 三态、用户名/密码分框、`hasAuth` 提示与清除凭据；锁态只禁凭据输入。
- `设置 → 供应商` 编辑表单加「代理覆盖」三态（跟随全局 / 直连 / 自定义代理），provider 卡片显示直连/自定义 badge；新供应商保存后再配置覆盖。
- 新增 `settings/ProxyFields.tsx` 共用表单；`ProviderDraft` 不新增 proxy 字段，代理配置不进 `extra_json`。

---

## 二、验收

- **新增 `accept-proxy.mjs` 30 项**，登记进 `scripts/lib/suites.mjs`；覆盖路由矩阵、API 校验与锁态、信封生命周期、备份/删 provider、热切换、慢流/重定向、并发连接池与 LRU、守卫对齐。
- **全量 145 套 / 4709 项全绿**、`accept-count` 0 漂、`check-promises` 新增违规 0、`check-closeout` 14/14。
- 既有专项：`accept-outbound` 27/27、`accept-brake-abort` 21/21、`accept-passphrase` 12/12；双端 `npm run typecheck` 0 错。
- `npm run build` 通过；dist 重启后 `/api/health` = `version 1.12.0 / schema 14`，live vault 用文档公开的测试口令解锁。

---

## 三、升级提示

- schema 不变（v14），无迁移；没有 `outbound.proxy*` 的库行为与 v1.11.0 相同。
- 有 `PODCHAT_PROXY` 的部署：DB 全局 `direct/proxy` 在 Layer 4 盖过 Env，只有 `inherit` 才落回 `PODCHAT_PROXY`；`PODCHAT_PROXY_DISABLE` 仍在 Layer 3 最高。
- 恢复备份后代理凭据需重新录入（`hasAuth=false`）；provider API key 的恢复口径不变。
- 旧版本读 v14 库会忽略 `outbound.proxy*` 键；DB 代理不生效，Env 路径照旧。
