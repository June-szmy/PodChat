# CHANGELOG · v1.12.0-remote.1

> 分支：**`remote`**（自用分支，基线 v1.12.0 / `30d525d`）· 主线 `main` 不含本版 · schema **v14**（不变）· by 知理
> 发布日期：2026-12-19 · 状态：已验收、云端已部署（2026-12-19 02:20，见 `docs/reference/REMOTE-DEPLOY.md` §7）、未打包
> 设计定稿：[`docs/design/20261218/DESIGN-20261218-remote-access-draft.md`](../design/20261218/DESIGN-20261218-remote-access-draft.md)（v2.2 / 定稿）
> 评审存档：[`docs/reviews/20261218/REVIEW-20261218-remote-access.md`](../reviews/20261218/REVIEW-20261218-remote-access.md)

---

## 一句话

**远程访问模式**：经云端 HTTPS 反代 / frp 隧道访问 PodChat 的默认关闭开关。填一个外部 `https://host[:port]`（域名或公网 IP）；开启后 Host / Origin 只认它，**所有 `/api/*` 与 WebSocket（含回环 127.0.0.1）都要访问令牌**，远程 Host 下发的 cookie 带 Secure，换令牌 / 开关远程模式会断开已握手的 WS。

---

## 一、核心改动

### 1. 配置与热生效（`core/remote.ts`）

- `settings.value_plain` 的单行 JSON `remote.access = { v: 1, enabled, origin }`；共用一把 `lan.token`。缺行 → 未启用。
- `normalizeRemoteOrigin` 只收 `https://host[:port]`（可省略尾斜杠，默认端口去掉、host 小写）；拒绝 http、带路径 / 查询 / 片段 / userinfo。不升 schema（v14）。
- `GET/PUT /api/remote`（新增 2 条路由，147 → 149）：PUT 同步完成「校验 → 单行写库 → 换内存快照」，没有 `await`。响应 `{ enabled, origin, active, problem, link }`：`enabled` 是库里的开关，`active` 是本进程是否生效，坏配置降级时 `enabled:true, active:false, problem` 可见。
- 启动 `bootRemoteAccess`：坏 `remote.access`（坏 JSON / 不认识的 v / 非 https origin）→ 未激活并 WARN，不崩、不覆写库；关远程 / 合法启用都是下一次请求立即生效，不需重启。

### 2. 门禁收口（`api/access.ts`）

- `needsToken(url)` 是唯一判定点：`lanActive() || strictLoopback() || remoteActive()` 时 `/api/*` 要令牌，`/api/ext/*` 与 `/api/lan/auth`、`/api/lan/required` 豁免；静态壳子放行。HTTP（`api/app.ts`）与 WS（`api/ws.ts`）共用。
- `loopbackFree(ip)`：只有非远程、非严格测试时才给回环免令牌。远程模式下 127.0.0.1 同样 401。
- 凭证只认 `Authorization: Bearer`、`x-podchat-token`、cookie；**远程激活时不读 `?token=`**（不让令牌进云端访问日志 / 浏览器历史）。`/api/lan/auth` 的 body token 比较改为 `timingSafeEqual`。
- Host：原名单（本机名 / 回环 / LAN 模式下的字面私网 IP）在远程激活时加一个精确的远程 host；剥端口、去方括号、小写后相等，不做后缀 / 通配；尾点 / 超串 / 前缀都拒；`X-Forwarded-Host` 不参与判定。
- Origin（HTTP 写请求的 CSRF + WS 握手）：远程 Host 必须 `URL(origin).origin === remote.origin`（scheme + host + port 全比；大写 / 默认端口归一），`null` / 解析失败 / 错 scheme / 错 host / 错 port / 本地 origin 都拒。
- 远程 Host 的 `/api/ext/*` 一律 403 `REMOTE_EXT_DISABLED`（本机 Host 的 key 通道照旧）。

### 3. 限流与 WS 断线

- 新增 `remote` 限流桶（进程内，10 分钟 8 次 → 429 5 分钟，`Retry-After`）：HTTP、WS、`/api/lan/auth` 三处共用（远程激活时）。**先验凭证**：正确令牌 / cookie 即便桶在封禁期也放行并清桶；错的才计数 / 封禁。非远程（LAN / 严格回环）保持原顺序与按 IP 的桶。
- WS 握手：Host / Origin / 令牌走同一套 helper；缺 Origin 的原生客户端也要令牌。失败同进 remote 桶。
- 新增 `dropAllWs()`：`PUT /api/lan { rotate: true }`、远程快照变化（开启 / 关闭 / 改 origin）时关闭全部已握手 WS（code 4001，客户端走既有退避重连）。

### 4. Cookie

- `Set-Cookie` 仍是 `podchat_lan=<sha256(令牌)>; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`；响应给远程 Host 时追加 `; Secure`，本机 / 局域网 Host 不加。自动下发与 `/api/lan/auth` 两处同口径。
- 远程激活时自动下发 cookie 同样不读 `?token=`。

### 5. 本机专属能力与测试口

- `localOnlyReason()` 在远程激活时直接拒绝：`POST /api/files/open`、`POST /api/files/reveal`、`POST /api/agents/:id/open-workspace` → 403（不带 remote 时旧口径不变）。
- `GET /api/health` 的 `local` 在远程激活时为 `false`（前端据此把「打开 / 打开文件位置」置灰）。
- `/api/__mock__/script|clear|calls` 在远程激活时 404（`mockDisabled` 同步 `GET /api/lan.mockDisabled`）。
- `GET /api/ext/me` 的 `files.shared.root` / 只读区 `root` 在远程激活时不给（`expose_paths` 开关值不改）。

### 6. 界面

- `设置 → 安全` 新增「远程访问（反代 / 隧道）」区块：状态（生效 / 已保存未生效 / 问题原因）、外部地址输入框、启用 / 关闭按钮、生效后显示带 `#token=` 的远程入口与复制按钮；保存后当前页用同一把令牌接上 cookie，不立刻弹令牌卡。
- `POST /api/lan/required` 响应加 `remote` 字段；`App.tsx` 令牌卡文案从「开了局域网访问」改成「需要访问令牌」。
- `apps/web/src/lib/api.ts` 新增 `RemoteAccessState`、`api.remote()`、`api.setRemote()`。

### 7. 守卫 / 文档

- routes snapshot 147 → 149；settings-decls 53 → 54（`RemoteSection`）；`accept-remote` 27 项登记进 `scripts/lib/suites.mjs`。
- `docs/design/20261218/DESIGN-20261218-remote-access-draft.md` v2.2 定稿（公网 IP + Let's Encrypt IP 证书口径，Q1~Q6 已定，§8 实施记录）；`docs/reviews/20261218/REVIEW-20261218-remote-access.md`。
- `docs/reference/CONFIG.md` 重生成（ext.ts 行号随 `isExtPath` 搬迁变化）。

---

## 二、验收

- 新增 `accept-remote` **27 项**：R01~R27 覆盖 origin 校验与归一、远程 Host / 回环强制令牌、remote 桶先验凭证、`?token=` 阴性、Secure cookie、Host 精确匹配与大小写 / :443 / X-Forwarded-Host、WS 正常 / 坏 Origin / 无 Origin / 无凭证、CSRF、本机专属关闭、mock 404、ext 403 与本机 root、热生效、重启持久化、坏配置降级、LAN 并存、三面共享桶、严格回环回归、WS 断线 4001、WS 失败计数。
- 全量：**146 套 / 4736 项全绿**（此前 145 / 4709）；`accept-lan` 28/28、`accept-route-split` 44/44、`accept-settings-split` 24/24、`accept-config-doc` 10/10、`accept-proxy` 30/30、`accept-portable` 33/33；`accept-count` 0 漂、`check-promises` 无新增、`check-closeout` 14/14。
- 双端 `npm run typecheck` 0；`npm run build` 通过；dist 重启后 `/api/health` = `version 1.12.0-remote.1 / schema 14`。
- **手测（真链路）**：见 §四「升级 / 启用」。自动套件只在本机用 `node:http` 伪造 Host / Origin 并起独立数据目录，不经过真实 Caddy / frp / Let's Encrypt IP 证书。

---

## 三、升级 / 回滚

- 旧数据无需迁移：没有 `remote.access` 行就是关闭，行为与 v1.12.0 相同。
- 关闭：`设置 → 安全 → 远程访问` 点「关闭远程访问」，或删掉 `settings` 里 `remote.access` 一行。立即恢复原有回环免令牌 / 局域网行为。
- 回滚到 v1.12.0 二进制兼容（多余的 settings 行被忽略）。
- **上线顺序**（否则 403 或暴露）：① 云端 Caddy 用 Let's Encrypt IP 证书接 443 → ② frps `proxyBindAddr=127.0.0.1`，1967 不对公网；frps 控制口收口 → ③ 恢复 frpc（type=tcp，localPort 2333）→ ④ PodChat 设置里填 `https://<公网IP>` 启用 → ⑤ 手机蜂窝网络手测。
- 当前状态：本机 `frpc` 仍停着；云端 1967 未监听（已探测）。云端需要六月的 SSH 操作。

---

## 四、已知边界（没验过 / 不修）

- **IP 可能变**：云主机临时公网 IP 停机后会变，变了要重新在设置里改 origin；固定 IP 更稳。
- **证书只有 6 天**：Let's Encrypt IP 证书是 `shortlived` profile（约 160 小时），自动续期依赖 Caddy 一直在线；这是 Let's Encrypt 的规则，不是本应用的事。
- **TLS 终止在云端**：云端能看到明文流量与 vault 口令（`/api/unlock` 仍服务端派生）；前端派生 / 端到端不在这一版。
- **访问令牌 = 全部权限**：单用户，拿到令牌的人就是「你」；没有按设备撤销、没有二次验证。
- **`Secure` 只是浏览器属性**：PodChat 看不到 TLS；「只接受 https origin」是配置校验，链路安全靠云端反代 + 端口收口。
- 未做：多 origin / 通配符 / 路径前缀反代、主机名重写、SOCKS 代理、Tailscale / Cloudflare Tunnel 集成（以后想换入口只改 origin，不改代码）。
- 真机手测（iPhone / Android 蜂窝 + 自带 VPN 不影响）尚未做；云端、HTTPS、wss、Secure cookie 已在本机经公网入口实测通过，真手机留待六月。
