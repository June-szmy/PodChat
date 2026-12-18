# DESIGN：远程访问（经云端 frp 隧道 + HTTPS 反代）

> 分支：`remote`（自用分支，基线 v1.12.0；主线 `main` 不含本功能）
> 状态：**v2.2 定稿 + 已实施（v1.12.0-remote.1）** —— 2 轮评审小克 / 小嘎 / 小白 3/3「能」，阻塞项 0；六月 2026-12-18 23:21 选「公网 IP 直接访问，暂时性的」，23:56 回「开工吧」；Q2 由六月问「专属功能指哪些」，其余按默认。
> by 知理 · 生成于 2026-12-18 22:45 · v2 更新于 22:52 · v2.1 更新于 22:53 · v3 搁置 23:08 · **v4 / 定稿 23:21（公网 IP + Let's Encrypt IP 证书；改用 §3.1 的 IP 口径）**
> 基线：v1.12.0 / schema v14 / 145 套 4709 项全绿（`accept-count` 0 漂，`check-closeout` 14/14）
> 需求原话（2026-12-18）：六月「继续开发 podchat。目前只有局域网模式，我搞了个云服务器当中转，要怎么搞比较好」；随后「我现在已经通过 frp 连回来了，返回内容是 host 头不被允许」

## 0. 一句话

PodChat 新增一个默认关闭的「远程访问」开关：填一个外部 HTTPS 地址（如 `https://podchat.example.com`），开启后 PodChat 只认这个 origin 的 Host / Origin，**所有 `/api/*` 与 WS（含回环来的请求）一律验访问令牌**；云端用现成 frp + Caddy 终止 TLS 并转回本机，不在 PodChat 里另写中转协议。

### 0.1 最需要评审的 4 条方向

| # | 方向 | 为什么值得单挑 |
|---|---|---|
| A | **不内建中转协议、不内嵌 frpc**；PodChat 只补「在反代 / 隧道后面能安全运行」这一层 | 六月已经有 frp 在跑；自己写云端协议要新增攻击面、新组件、升级维护。反方观点：如果目标是「产品化一键远程访问」，标准 frp 配置对普通用户太重 |
| B | **远程模式开启时，回环不再免令牌**（连 `127.0.0.1` 直连本机也要令牌） | 现有 frpc 把隧道流量从 `127.0.0.1` 送进 PodChat，服务端无法区分它和本机浏览器。只在 Host 白名单加域名，会留下「Host 换成 localhost 就免令牌」的口子（已实测） |
| C | **Host 名单 + Origin 精确匹配 + 仅收 https origin，三处一起收口** | 现行 Origin 校验只看 hostname / 端口，不看 scheme；远程域名会同时打开 CSRF 面。HTTP 与 WS 两处判定必须同一份 helper |
| D | **远程模式期间，本机专属能力对所有请求关闭；公网域名上的 `/api/ext/*` 直接拒绝** | 现有 `/api/health.local`、`localOnlyReason` 认「回环 + 无代理头」，frp TCP 隧道不带代理头；按请求猜本机会留缝。外部通道是给本机自动化用的，不随远程入口对公网开放 |

### 0.2 关键决定速查

| 问题 | 决定 | 依据 |
|---|---|---|
| 云端中转 | 沿用 frp + 云端 HTTPS 反代（Caddy 或 nginx）；不新写协议、不内嵌 frpc | 已实测 frpc/frps 在跑；TLS 与证书交给成熟组件 |
| 外部入口数 | **单 origin**，只接受 `https://host[:port]`；不带路径 / 查询 / 片段 / userinfo | 精确白名单；多入口等有真实需求再加 |
| 配置存储 | **单行 JSON** `settings['remote.access'] = {v:1, enabled, origin}`；不升 schema（仍 v14） | 一行写完不会出现两个键只写进去一半 |
| 生效时间 | **热生效**：`PUT /api/remote` 同步「校验 → 单行写库 → 换内存快照 → 回应」，中间无 `await`；启动时从库读 | 不换监听地址；库值就是真相，写成功才换内存 |
| 需要令牌的范围 | `remoteActive()` 为真时，`/api/*`（除既有两个豁免 `/api/lan/auth`、`/api/lan/required`）与 `/ws` 全部要令牌；**无回环豁免**；**远程模式下不认查询串 `?token=`**（只认 Bearer / `x-podchat-token` / cookie） | 现有 frpc TCP 隧道从回环进；查询串令牌会进云端访问日志和浏览器历史 |
| 令牌验证 | 一个共享 helper（HTTP、WS、`/api/lan/auth` 三处都用），不各写一套 | 三处各写会产生「HTTP 拦住、WS 漏掉」类回归 |
| Host 白名单 | 原名单 + `remote.origin` 的 host（仅当远程模式激活）；剥端口、去方括号、小写后精确相等 | 防 DNS rebinding；不放通配符、后缀匹配 |
| Origin 校验（HTTP 写 / WS） | 远程 host 的请求只认 `origin === remote.origin`（URL 归一）；`null` / 解析失败 / 错 scheme / 错 host / 错 port 全拒；其余入口沿用现行判定 | scheme + host + port 一起比 |
| 登录凭证 | 复用 `lan.token`（32 字节）；不新增第二把令牌 | 单用户；轮换一处同时作废 LAN / 远程旧 cookie |
| Cookie | 同 `podchat_lan`；**远程 host 的响应加 `Secure`**，本地 / 局域网不加；`HttpOnly; SameSite=Strict; Max-Age=2592000` 不变 | 远程只应走 HTTPS；LAN 的 HTTP 不能加 Secure |
| 失败限流 | 远程激活时所有令牌失败（HTTP + WS + `/api/lan/auth`）记入独立 `remote` 桶（8 次 / 10 分钟 → 429 5 分钟）；**先验凭证：正确令牌 / cookie 即使桶在封禁期也放行** | 隧道客户端在服务端都像回环，按 IP 分桶会被一人打满锁死所有人 |
| 已建立的 WS | 轮换令牌、开启 / 关闭 / 改远程 origin 时**主动关闭全部已握手的 WS**；前端走既有退避重连 | 否则关闭远程或换令牌后，旧连接还继续收广播，等于没立刻失效 |
| 本机专属 | `remoteActive()` 时：`localOnlyReason` 一律拒绝、`/api/health.local=false`、`/api/__mock__/*` 404、`/api/ext/me` 的 `files.root` 不给 | 回环地址在隧道后面不代表本机 |
| 外部通道 `/api/ext/*` | **Host 命中远程 host 时一律 403**；本机 Host（127.0.0.1 / localhost）照旧（key 鉴权） | 远程入口只给人用的 Web UI；公网不额外开放自动化面 |
| TLS | 云端 Caddy 终止；用 **Let's Encrypt IP 地址证书**（`shortlived`，约 6 天，自动续期，Caddy ≥ 2.11.4 支持自动申请）；PodChat 不监听公网、不内建证书；只收 `https://` origin | 六月 2026-12-18 23:21：「能直接通过 ip 访问吗，因为这个可能是暂时性的」——不买域名；IP 证书 2026-01 起 GA（letsencrypt.org/2026/01/15/6day-and-ip-general-availability）。只接受 https scheme；链路靠云端反代与端口收口（§3.1） |
| 多用户 / 账号 | 不做；令牌即「你」 | 沿用现有单机边界 |

## 1. 目标 / 非目标

### 目标

1. 手机 / 外出浏览器经 `https://<域名>` 打开 PodChat，能正常登录令牌、聊天、看附件、上传、WS（含重连）。
2. 公开入口不依赖「猜不到地址」：Host / Origin 精确、令牌强制（含回环）、失败有界。
3. 关闭远程模式后行为回到 v1.12.0：局域网模式与纯本机模式都不变。
4. 不改 schema、不改局域网开关语义、不改 `/api/ext/*` 的本机 key 鉴权。

### 非目标

- 多用户、账号、权限分级；访问令牌仍是「拿到的人就是你」。
- 内建 frpc / frps、云端组件安装、证书申请与续期、隧道健康检查、断线自动拉起。
- 多外部 origin、通配符域名、路径前缀反代（`/podchat/`）、Host 重写场景（云端 `hostHeaderRewrite` 改成别的名字再转）。
- 公网 HTTP 明文访问；远程模式下不提供无令牌入口、不提供按路径豁免、不认 URL 里的 `?token=`。
- 从公网域名调用 `/api/ext/*`（远程模式默认拒绝；本机调用不受影响）。
- TOTP / 二次验证、设备管理、按设备撤销（轮换令牌是全量撤销）。
- 改 vault 解锁口令的派生位置（前端派生 A / 后端派生 B 维持现状，见 §3.11 边界）。
- 内网穿透类替代方案（WireGuard / Tailscale / Cloudflare Tunnel）的集成。

## 2. 现状与约束

- 版本 v1.12.0、schema v14。服务 `0.0.0.0:2333`，当前 `lan.enabled=1`（`GET /api/lan`：`binding=lan`、`needsRestart=false`）。
- 本机 frpc：`G:\frp\frpc.toml` 为 **`type="tcp"`**，`localIP=127.0.0.1 localPort=2333`，`remotePort=1967`，云端 frps 0.72.1。隧道把公网请求从 **127.0.0.1** 交给 PodChat，且不改写 Host。
- 2026-12-18 22:38 实测（已停掉本机 frpc 止血）：
  - 默认 Host（公网 IP:1967）→ 403 `FORBIDDEN_HOST`，与六月看到的一致；
  - 手工带 `Host: localhost`、**不带任何令牌**，经隧道 `GET /api/lan` = 200、`GET /api/bootstrap` = 200。
  - 根因：`api/app.ts:58-65` 的 `authRequiredFor` 只在 `lanActive() || strictLoopback()` 时要令牌；`app.ts:80` 对回环直接放行；`api/ws.ts:54-57` 同样有回环豁免。Host 白名单（`core/lan.ts:178-188`）只是把它们挡在门外的那把「不认域名」的锁。
- 现有相关判定点（这轮必须全部过一遍，不能只改 app.ts）：
  - `api/app.ts`：`authRequiredFor`、`checkLanAuth`（回环免令牌 / 限流桶按 `req.ip`）、`onRequest` 的 Host 校验（:172-181）、CSRF Origin（:195-212，只查 host + 端口，**不查 scheme**）、Set-Cookie（:215-220，无 `Secure`）。
  - `api/ws.ts`：Host（:38-39）、Origin（:41-50，`isAllowedHost(hostname) || allowOrigins.includes(origin)`）、令牌（:54-69，回环免）。
  - `api/routes/lan.ts`：`/api/lan/required` 的 `required`、`/api/lan/auth`（豁免且**不计失败**、cookie 无 `Secure`、token 用 `!==` 比较）、`/api/lan` 的 `mockDisabled`。
  - `api/routes/shared.ts`：`mockDisabled`（仅 `lanActive()`）、`localOnlyReason`（回环 + 无代理头）。
  - `api/routes/system.ts:100-105`：`/api/health` 的 `local` 标志（同样口径）。
  - `api/ext.ts:865`：`files.root` 只在回环时给；`isExtPath` 用 `new URL(rawUrl,'http://x').pathname` 归一后判。
  - `core/lan.ts`：`isAllowedHost(host, lan)`、`isLoopbackAddress`、`activeTokenOf`、`rotateLanToken`（换令牌会刷新内存令牌，cookie = sha256(令牌)）。
- 前端：`lib/api.ts` 从 `location.protocol` 选 `ws`/`wss`，`fetch` 带 `Authorization: Bearer <lanToken>`；`lib/lan.ts` 从 `#token=` 捕获并 `POST /api/lan/auth` 换 cookie；`App.tsx` 的 `LanAuthOverlay` 在 `/api/lan/required` 为真时出现。远程 HTTPS 下 wss 自动成立，不用改协议。
- 现有边界：`docs/design/spec/06-运行态与可靠性.md` §25.7「不能用域名反代 / 不是公网方案」；`docs/KNOWN-ISSUES.md` 有同类表述。这轮新增「远程访问模式」，两处要改成「局域网模式如此；经隧道 / 反代走远程模式」。
- `/api/ext/*` 不吃局域网令牌（只认 `pk_ext_*` key）。远程域名下若不收口，它也会被公网访问到；本稿 §3.8 决定在远程 host 上直接拒绝。

## 3. 方案

### 3.1 部署形态（运维契约，不是 PodChat 代码）

```
手机 / 外出浏览器
   │ HTTPS 443（Let's Encrypt 证书、HSTS、80→443）
   ▼
云服务器：Caddy（或 nginx）终止 TLS ── HTTP ──► frps 的代理监听（只绑 127.0.0.1）
                                                   │ frp 隧道（frpc 主动外连，可 TLS + token）
                                                   ▼
本机：frpc ── HTTP（Host=外部域名）──► PodChat 127.0.0.1:2333
```

- frps 的 `proxyBindAddr = "127.0.0.1"`（0.72.1 支持）或云主机防火墙只允许本机访问 `1967`；**`1967` 不对公网监听**。
- Caddy 反代 `https://<域名>` → `http://127.0.0.1:1967`，保留原始 Host 与 WS Upgrade；上传体上限维持 PodChat 的 32MB。
  - 手机访问的 URL 形如 `https://<公网IP>/#token=<lan.token>`（例如 `https://34.84.231.214`），首访后存 localStorage / cookie，地址栏擦掉片段。Caddy 站点写 `34.84.231.214 { tls { issuer acme { profile shortlived } } reverse_proxy 127.0.0.1:1967 }`；IP 需固定（临时 IP 停机后会变）。以后若改用域名 + Cloudflare Tunnel，只改 PodChat 里配置的 origin，代码不用动。
- frps 控制口 `7000` 同样需要收口：建议 `transport.tls.force = true` + `auth.method = "token"` 强随机 token；这属于云端运维，写进部署文档，不在 PodChat 代码里。
- 当前 frpc 是 `type="tcp"`。转成推荐形态时 frpc 可继续用 TCP（Caddy → 127.0.0.1:1967；Host 原样透传），也可以换 `type="http"` + `customDomains`（frps 另开只绑回环的 `vhostHTTPPort`）。设计不依赖 frp 具体类型：**无论哪种，PodChat 在远程模式下都不信回环、不信 Host 判定本机**。
- 若临时不改 TLS：本机 `frpc` 保持停着或 1967 只允许自己的 IP。不要在公网 HTTP 上输入访问令牌或 vault 口令。

### 3.2 配置与状态（`core/remote.ts` 新建；`main.ts` / 新路由接线）

- **单一设置行**：`settings['remote.access']` 明文 JSON：`{ v: 1, enabled: boolean, origin: string }`。不再用两个键。
  - 缺行 / `enabled:false` → 未启用。
  - JSON 坏 / `v` 不认识 → 读作 `{enabled:false, origin:'', problem:'REMOTE_CONFIG_INVALID'}`，启动打一次 WARN，不覆写库。
  - `enabled:true` 但 origin 归一化失败 → `{enabled:true, origin:<原值>, problem:'REMOTE_ORIGIN_INVALID'}`，启动打一次 WARN，不激活。
- `normalizeRemoteOrigin(raw)`：`new URL(raw.trim())`；要求 `protocol === 'https:'`、`username === ''`、`password === ''`、`pathname === '/'`（允许省略尾斜杠）、`search === ''`、`hash === ''`、`hostname` 非空；返回 `url.origin`（默认端口去掉，host 小写）。不合规返回 `null`。
- 进程状态：`activeRemoteOrigin`（`''` = 未激活）+ `remoteProblem`（`''` | `'REMOTE_ORIGIN_INVALID'` | `'REMOTE_CONFIG_INVALID'`）。`remoteActive()`、`remoteOrigin()`、`remoteHost()`、`isRemoteHostHeader(host)`、`remoteStatus()`。`applyRemoteSnapshot(cfg)` 是唯一写入口。
- 启动（`main.ts`，在 `activateLan` 之后）：`readRemoteConfig()` → 解析 / 校验 → `applyRemoteSnapshot`（坏配置 → 未激活 + WARN）。令牌仍由 `readLanConfig()` 保证存在。
- `PUT /api/remote`：body `{ enabled: boolean, origin?: string }`。
  - `enabled=false`：新配置 `{enabled:false, origin: 已有或 body 给的值}`，写一行、换快照；`problem=''`。
  - `enabled=true`：取 body.origin（缺省用库里的）、归一化；不合法 → 400 `{ error: 'REMOTE_ORIGIN_INVALID', message }`，**不写库、不换快照**；合法 → 写一行 `{v:1,enabled:true,origin}` → 换快照（problem 清空）。
  - 整个处理同步（无 `await`）：校验、`setSetting`、换内存、清 / 关 WS 一次完成；Node 单线程下并发 PUT 串行。`setSetting` 抛错 → 500，内存不动（仍是旧快照，与库一致）。
  - 响应与 `GET /api/remote` 同形：`{ enabled, origin, active, problem, link }`。
    - `enabled` = 库里保存的开关值；`active` = 本进程实际生效（`enabled && !problem && 已激活`）；坏配置降级时 `enabled:true, active:false, problem` 明确可见，UI 显示「已保存但未生效」。
    - `link = active ? origin + '/#token=' + lan.token : null`。
- 启动 / 换快照都会调用 WS 的 `dropAllWs()`（§3.5）；`rotateLanToken()` 的调用点（`PUT /api/lan { rotate:true }`）也调用它。
- `settings-decls` 同步新增 `remote.access` 一项。
- **不升 schema**（仍 v14），无迁移。

### 3.3 Host 白名单

- `isAllowedHost` 增加一个入口：`remoteActive() && h === remoteHost()` → 放行。判断在剥端口、去方括号、小写之后（沿用 `normalizeAddr`）。
- 原名单继续有效：`localhost` / `::1` / `127.0.0.1` / 本机 hostname；LAN 模式下加字面私网 IP。**不**用后缀匹配、通配符、`endsWith`。
- 远程模式**关闭**时，远程 host 不在名单里：与现在一样 403 `FORBIDDEN_HOST`。
- `X-Forwarded-Host` / `Forwarded` 不参与 Host 判定；带 `:443` 的 `Host: podchat.test:443` 剥端口后与 `podchat.test` 同判。
- 403 文案保持 `FORBIDDEN_HOST`。

### 3.4 Origin / CSRF / WS

- 新增共享 helper（放 `core/remote.ts`，**HTTP 与 WS 共用同一份**）：
  - `isRemoteRequestHost(hostHeader)`：剥端口、小写后等于 `remoteHost()` 且 `remoteActive()`。
  - `originAllowed(originHeader, hostHeader)`：
    - Host 是远程 host → `try { new URL(originHeader) } catch { return false }`；`u.origin === remoteOrigin()` 才 true（`u.origin` 已归一小写 host、去默认端口；`Origin: null` 抛错或落到不相等 → false）；
    - Host 不是远程 host → 沿用现行本地判定（`isAllowedHost(u.hostname, lan)` 且端口为空或本进程端口），解析失败 false。
- HTTP `onRequest` 的 CSRF（§2 :195-212）：有 `Origin` 的非 GET/HEAD/OPTIONS 请求改调 `originAllowed(origin, hostHeader)`；无 Origin 的脚本请求维持现状。`https://PODCHAT.TEST` 经 URL 归一等于配置 origin；`http://podchat.test`、`https://evil.test`、错端口、`null`、本地 origin 一律 403 `CSRF`。
- WS `upgrade`（`api/ws.ts:41-50`）：有 `Origin` 时用同一 `originAllowed(origin, req.headers.host)`；**没有 Origin 的原生客户端**只看 Host + 令牌（没有 Origin 不等于免令牌）。`allowOrigins`（main.ts 的 localOrigins）只留给本地。
- 远程 host 的 `/api/ext/*`：在 Host 校验后、令牌校验前直接 403 `REMOTE_EXT_DISABLED`（无论 key 是否有效）。本机 Host 的 `/api/ext/*` 不走这条（仍 Bearer key）。

### 3.5 令牌、回环与 WS 断线

- **鉴权判定收口**：`core/lan.ts`（或新 `core/access.ts`）提供唯一 `needsToken(url)`，给 `authRequiredFor`（HTTP）与 WS 共用；不再复制三个布尔条件。真值表：
  | remote | lan | strictLoopback | `/api/*` 要令牌？ | 回环免？ | WS 要令牌？ |
  |---|---|---|---|---|---|
  | 关 | 关 | 关 | 否（现状） | 是 | 否 |
  | 关 | 开 | 关 | 是（现状） | 是（现状） | 是，回环免 |
  | 关 | 任意 | 开（仅测试 env） | 是 | 否 | 是，不免 |
  | 开 | 任意 | 任意 | 是 | **否** | 是，不免 |
  - `/api/ext/*` 仍不进 `needsToken`（先被 §3.4 的远程 host 403 挡掉；本机 Host 仍只认 key）。
  - `needsToken` 对非 `/api/` 静态路径返回 false；两个 `AUTH_EXEMPT` 路径（`/api/lan/auth`、`/api/lan/required`）仍为 false。
- **凭证验证收口**：`checkCredential(req)` 返回 `{ ok, via }`，只读 Bearer / `x-podchat-token` / cookie（**远程激活时不读查询串 `?token=`**）；HTTP `checkLanAuth`、WS 握手、`/api/lan/auth` 三处都用它。`/api/lan/auth` 的令牌比较改定长比较（`timingSafeEqual` 语义）。
- `checkLanAuth`：`needsToken(req.url)` 为真才走下面；`if (!strictLoopback() && !remoteActive() && isLoopbackAddress(req.ip)) return null;` 然后按 §3.7 的桶规则验证。
- WS 握手：直接调用同一个 `needsToken('/api/health')`（不再写「等价规则」）；`loopbackFree = !strictLoopback() && !remoteActive() && isLoopbackAddress(remote)`；Bearer 或 cookie 走 `checkCredential`；失败进 remote 桶规则同 HTTP。
- 三种带法：Bearer、`x-podchat-token`、cookie 继续有效；`POST /api/lan/auth` 的 body token 不变；查询串令牌只在非远程模式保留（兼容既有 LAN 用法）。
- **WS 立即失效**：`api/ws.ts` 导出 `dropAllWs()`，遍历 `wss.clients` 逐个 `close(4001, 'auth changed')`（`closeWs()` 是关服务，不用它）。触发点：`rotateLanToken` 的调用处、远程快照实际变化时（开启 / 关闭 / origin 改变）。前端既有退避重连会自然重连；本地局域网页面同受影响但会重连。
  - 边界：已经通过 `onRequest` 的在途 HTTP 请求不回溯（下一次请求按新状态）；测试只断言「新请求」与「已握手 WS 被关闭」。
- 复用同一把 `lan.token`；`rotateLanToken()` 立即刷新内存令牌，旧 cookie（sha256 值）一律失效。

### 3.6 Cookie

- `Set-Cookie` 格式不变：`podchat_lan=<sha256(token)>; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`。
- 回复请求是远程 host（`isRemoteRequestHost(req.headers.host)`）时追加 `; Secure`；来自 `127.0.0.1` / `localhost` / 私网 IP 的响应不加。两处都要传 host：`api/app.ts:215-220` 的自动下发、`api/routes/lan.ts` 的 `/api/lan/auth`。
- 明确边界：PodChat 看不到 TLS 终止，`Secure` 是标给浏览器的属性；HTTPS 由云端反代保证（§3.1）。公网 HTTP 访问远程域名时浏览器不会保存 / 发送 Secure cookie。
- 自动下发 cookie 的逻辑同样不再读查询串 token（远程模式下带 `?token=` 且无其他凭证 → 401，不种 cookie）。

### 3.7 失败限流（远程桶）

- 统一入口 `verifyTokenForRequest(req, { surface: 'http'|'ws'|'auth' })`：
  - 有效凭证 → `clearAuthFailures(bucket)` 后放行（远程分支即使桶在封禁期也放行，**先验凭证**）。
  - 无效 → 远程激活时桶键 `'remote'`，否则 HTTP/WS 用对端 IP（现状）；若 `authBlockedFor(bucket) > 0` → 429（WS 以 HTTP 429 + `Retry-After` 拒绝握手；`/api/lan/auth` 回 429 JSON）；否则记一次失败、`noteAuthFailure` 超阈值 → 429，否则 401。
- 阈值不变：10 分钟 8 次失败 → 封 5 分钟。HTTP、WS、`/api/lan/auth` 在远程激活时共享 `remote` 桶；`PUT /api/lan {rotate:true}`、成功登录清零该桶。
- **LAN 模式 / 严格回环模式保持现行顺序与行为**（先查桶；封禁期内对令牌也进不来，`accept-lan` 现有断言不改）。只有 `remoteActive()` 走「先验后封」的 `remote` 桶分支。
- `/api/lan/auth` 远程激活时：失败计入 `remote` 桶；封禁且无效 → 429；有效 → 200 并清桶。
- 边界：远程桶是全局的，攻击者仍可无限慢速试；令牌 256-bit 随机，在线枚举不可行。429 只延迟无效尝试。

### 3.8 本机专属能力、外部通道与 mock 接口

远程激活时（对所有请求，不分来源地址 / Host）：

- `localOnlyReason()` 直接返回拒绝（403），影响 `/api/files/open`、`/api/files/reveal`、`/api/agents/:id` 开目录那条（`agents.ts:444` 所在路由）等所有调用点；文案说明「远程访问模式开着」。
- `/api/health` 的 `local` 改为 `false`（`system.ts:100-105` 再与 `!remoteActive()` 相与）；前端右键菜单的「打开 / 打开文件位置」随之灰掉。
- `mockDisabled` 改为 `lanActive() || remoteActive()`：`/api/__mock__/script`、`/clear`、`/calls` 404；`/api/lan` 的 `mockDisabled` 字段同源。
- `api/ext.ts:865` 的 `canExposeRoot` 加 `&& !remoteActive()`：`/api/ext/me` 的 `files.root` / 各区 `root` 不给（`expose_paths` 开关值本身不改）。
- 远程 host 的 `/api/ext/*` 在 onRequest 直接 403 `REMOTE_EXT_DISABLED`（见 §3.4）；本机 Host 的调用不受影响（只少了本机路径，开关关着时本来也不给）。
- 关掉远程模式即恢复（热生效）；不需要重启。

### 3.9 API + UI

- 新 API：`GET /api/remote`、`PUT /api/remote`（均在 `/api/*` 内，远程激活时需令牌；走 §3.7 的桶）。响应形如 §3.2；路由器登记进 routes 快照（实施时更新计数）。
- 设置 → 安全，`LanSection` 下方新增 `RemoteSection`：
  - 标题「远程访问（反代 / 隧道）」；开关；输入框「外部访问地址」占位 `https://podchat.example.com`；保存按钮；当前状态展示 `enabled / active / problem`：`enabled && !active` 时显示「已保存但未生效」+ problem。
  - 保存调 `PUT /api/remote`；400 把 `message` 显示在行内。
  - 启用后显示带令牌的可抄链接（响应 `link`）与一行事实说明：「开启后所有入口（含本机）都要访问令牌；打开文件位置 / 外部通道的本机路径在远程访问期间不可用；WS 会重连一次」。
  - 链接单独只读展示，不把 `#token=` 拼进普通输入框。
- `/api/lan/required` 响应改为 `{ required: needsToken('/api/health'), binding, remote: remoteActive() }`（仍豁免；`/api/health` 是普通 `/api/*` 路径，`needsToken` 为真等价于 `lanActive() || strictLoopback() || remoteActive()`）；前端 `api.lanRequired()` 类型放宽为带可选 `remote`。
- `LanAuthOverlay` 文案改成不限定局域网：「这台服务需要访问令牌：从设置 → 安全里抄带 `#token=` 的地址，或在这里贴令牌。」贴令牌逻辑不变。
- `GET /api/lan` 的 `mockDisabled` 加上 `remoteActive()`；`urls` 仍是局域网地址（远程链接在 `/api/remote`）。
- 保存远程开关后，若当前页面因此变成需要令牌（无 token 在 localStorage），前端收到 401 → 展示 `LanAuthOverlay`；可把 `PUT` 响应里的 `link` 显示给用户直接打开（含 `#token=`，会由既有 `bootstrapLan` 捕获并换 cookie）。

### 3.10 文档与边界更新（实施时）

- `docs/design/spec/06-运行态与可靠性.md`：§25.7「不是公网方案 / 不能用域名反代」改成历史边界 + 新 §25.8（远程访问模式：链路、Host/Origin/令牌/Secure/remote 桶/本机专属关闭/云端边界）；`docs/design/spec/08` 中与公网相关的表述同步。
- `docs/DESIGN.md` 版本沿革表、`docs/KNOWN-ISSUES.md`、`docs/changelogs/CHANGELOG-v1.12.0-remote.1.md`、`HANDOFF`、`INDEX`、`SUITES`、`todo/TODO.md` 按收尾清单。
- 云端部署说明写进 `docs/reference/` 或 `docs/handoff/` 附录：frpc 当前为 TCP、Caddy 站点、frps 只绑回环、防火墙、frps control token/TLS、域名与证书。
- 不修改历史 CHANGELOG / 旧交接。

### 3.11 明确边界（不修 / 不验）

- vault 解锁：远程模式没有改口令派生位置；`/api/unlock`、`/api/passphrase` 仍由服务端 scrypt 派生。TLS 在云服务器终止，云端（自己的服务器）能看到口令与所有明文流量。需要「云端也看不到口令」属于另一条线（前端派生 A / 端到端），这版不做。
- 访问令牌即「你」：拿到令牌的人能做令牌允许的一切（含改设置、看所有会话与文件）；远程模式没有独立账号或撤销单设备。
- 「HTTPS 只收 https origin」是配置校验，不是链路证明；PodChat 无法识别请求是否真经过了 TLS。真正限制靠 §3.1 的端口收口与云端反代。
- 自动验收不经过真 Caddy / frp / 证书；真链路手测在实施后另做（§5 末）。

## 4. 迁移 / 回滚

- 无 schema 变更，无数据迁移；新装无 `remote.access` 行 → 未启用，行为与 v1.12.0 一致。
- 回滚：UI 关开关或删 `remote.access` 一行；立即回到本地免令牌 / 局域网模式。回滚二进制到 v1.12.0 完全兼容（多出的 settings 行被忽略）。
- 上线顺序：先把云端 HTTPS 反代与端口收口做好（1967 只绑回环）→ 恢复 frpc → 再用 `PUT /api/remote` 启用远程模式 → 手机网络手测。顺序反了会得到 403 或暴露面。
- 失败态：非法 origin PUT 400 且状态不变；坏库行启动时降级为未激活 + WARN + `GET /api/remote` 的 `problem` 可见；`remote.active=true` 后云端不可用不影响本地。

## 5. 验收标准（新增 `accept-remote`，27 项；全量并入 146 套）

夹具：独立 `DATA_DIR` + 空闲端口起 `tsx apps/server/src/main.ts`；用 `node:http` 伪造 Host / Origin（fetch 改不了 Host，照 `accept-lan.mjs` 的 `rawHttpCall`）；WS 用 `ws` 客户端带自定义头；每轮清理失败计数。

| # | 断言（能红的） |
|---|---|
| R01 | `PUT /api/remote {enabled:true, origin:'http://podchat.test'}` → 400 `REMOTE_ORIGIN_INVALID`，`GET /api/remote` 仍 `active:false`、`problem` 不残留 |
| R02 | 非法 origin 逐项 400：带路径 `https://x.test/a`、带查询、带 `#`、带 `user:pass@`；`https://x.test/` 归一为 `https://x.test` 且 200；`https://X.TEST:443` 归一为 `https://x.test` |
| R03 | 有效 `https://podchat.test` 启用 → `enabled:true, active:true, problem:''`；`GET /api/lan/required` 仍免令牌 200 且 `required:true, remote:true` |
| R04 | 启用后，`127.0.0.1` 请求不带令牌 `GET /api/health` → 401；带正确 Bearer → 200（回环不再免） |
| R05 | 启用后，`Host: podchat.test`、无令牌 `GET /api/bootstrap` → 401（不是 200） |
| R06 | 错令牌 ×8 → 触发 429（带 `Retry-After`）；**同一封禁期带正确令牌或 cookie 的请求仍 200**（先验凭证）；成功后桶清零 |
| R07 | 正确 Bearer + 远程 Host 的 `GET /api/bootstrap` → 200；**`?token=<有效令牌>` 且无 header/cookie → 401**（远程不认查询串令牌）；带 `?token=` 同时带 cookie → 200 且响应无新 Set-Cookie |
| R08 | 远程 Host `POST /api/lan/auth` 正确 token → 200，`Set-Cookie` 含 `HttpOnly`、`SameSite=Strict`、`Secure`、`Max-Age=2592000` |
| R09 | 本地 Host `127.0.0.1:port` 的 `/api/lan/auth` → `Set-Cookie` **不含 Secure**（LAN HTTP 不回归） |
| R10 | 远程 cookie 能 `GET /api/bootstrap` 200；轮换令牌后旧 cookie → 401、新 token 可换新 cookie |
| R11 | WS：远程 Host + `Origin: https://podchat.test` + cookie → 101；同条件无凭证 → 401；**无 Origin + 无凭证 → 401**；无 Origin + 正确 Bearer → 101；无 Origin + 错 Bearer → 401 |
| R12 | WS 坏 Origin（远程 Host）逐项 403：`http://podchat.test`、`https://evil.test`、`https://podchat.test:444`、`null`、本地 origin |
| R13 | HTTP 写请求（Host 远程）坏 Origin 逐项 403 `CSRF`：`http://podchat.test`、`https://evil.test`、`https://podchat.test:444`、`null`、本地 origin；同条件 `Origin: https://podchat.test` / `https://PODCHAT.TEST` → 非 403 |
| R14 | Host 精确匹配：`podchat.test.evil.test`、`evil-podchat.test`、`podchat.test.` → 403 `FORBIDDEN_HOST`；`PODCHAT.TEST`、`podchat.test:443` → 放行到鉴权层（无令牌仍 401）；`Host: podchat.test` + `X-Forwarded-Host: evil.test` 与不带 XFH 同判 |
| R15 | 远程激活时 `GET /api/health`（带令牌）`local === false`；关远程后回环带令牌 `local === true` |
| R16 | 远程激活时，带令牌 `POST /api/files/open`、`POST /api/files/reveal` → 403；远程关闭后同一 loopback 请求不被 `remote` 拒（既有行为） |
| R17 | 远程激活时 `POST /api/__mock__/clear`、`GET /api/__mock__/calls` → 404；`GET /api/lan` 的 `mockDisabled === true` |
| R18 | 远程激活 + `external.expose_paths=1`：远程 Host 的 `/api/ext/me`（带有效 pk_ext key）→ 403 `REMOTE_EXT_DISABLED`；本机 Host 的同 key 请求 → 200 但无 `files.root` / 各 `root`；关远程后本机同请求带 `root` |
| R19 | 关闭远程：`PUT {enabled:false}` → `active:false`；远程 Host → 403；回环不带令牌 `/api/health` → 200；`local` → true |
| R20 | 热生效：PUT 生效后同一进程下一次请求立即按新口径；非法 PUT 不改变 `active/origin` |
| R21 | 重启持久化：启用远程 → kill → 同一数据目录冷启动 → 回环无令牌 `/api/health` 401、带正确 token 200；`GET /api/remote active:true` |
| R22 | 坏存量两例（各一进程）：(a) `remote.access={v:1,enabled:true,origin:'ftp://bad'}` → 不崩；`enabled:true, active:false, problem:'REMOTE_ORIGIN_INVALID'`；回环无令牌 200（LAN 关）、远程 Host 403；stderr/out 有 WARN。(b) 同一 key 为坏 JSON → `enabled:false, active:false, problem:'REMOTE_CONFIG_INVALID'` + WARN |
| R23 | LAN 并存（`lan.enabled=1`）：远程关闭时既有局域网行为不变（私网 IP Host + 无令牌 → 401；回环免）；开远程后私网 IP Host 无令牌 → 401、带令牌 200；`binding` 仍 `lan`；远程 Host 可用 |
| R24 | 远程激活时 `/api/lan/auth` 错令牌 ×8 → 429 `Retry-After`；同桶与 HTTP 共用（HTTP 错 4 次 + WS 错 4 次后 `/api/lan/auth` 错 1 次 → 429）；正确 token 仍 200 |
| R25 | 现有套件全绿：`accept-lan`（原项）、全量 145 套 4709 项 + 新套件并入；`accept-count` 0 漂、`check-promises` 0 新增 |
| R26 | WS 立即失效：远程 Host + 有效 cookie 的 WS 已连上；`PUT /api/lan {rotate:true}` → 该连接收到 close（4001）且旧 cookie 新握手 401；另起一进程：远程启用期间本机 Host 的 WS 已连上 → 关闭远程 → 旧连接被 close，回环免令牌可再握新 WS |
| R27 | WS 失败计数与先验凭证：远程激活后 8 次无凭证 / 错凭证的 WS 握手 → 第 9 次错凭证握手得到 HTTP 429；随后带正确 cookie 的 WS 握手仍 101（同一个 `remote` 桶） |

手测（实施后必须做，结果写验收报告）：真手机用蜂窝网络访问 `https://<域名>/#token=…` → 登录、发一条消息、上传一张图、看图片、刷新后自动恢复会话、断网后 WS 自动重连；在浏览器 Network 确认 WS 是 101（wss）、响应含 `Set-Cookie: ... Secure`；拔掉远程模式后同地址 403，本机恢复免令牌。同时实测 Caddy→frp→PodChat 的 Host 保留、上传体（> 几 MB 图）和 WS 升级；云端 1967 从外网连不上、只有 127.0.0.1 可连。

这版**不验**：Let's Encrypt 证书签发 / 续期（云端 Caddy 负责）；frps 控制口 TLS / token（运维）；不同浏览器的 cookie 细节；二进制产物的完整公网链路（自动套件只在本机伪造 Host / Origin / 头；真链路由上面的手测覆盖）。

## 6. 开放问题（要六月拍板）

| # | 问题 | 我的默认 |
|---|---|---|
| Q1 | 云端域名与 HTTPS：有没有现成域名解析到这台云服务器？没有的话用 `sslip.io` 之类、买一个，还是先走 VPN？ | **已定（2026-12-18 23:21 六月）**：公网 IP 直接访问（暂时性）；Caddy 用 Let's Encrypt IP 地址证书；不买域名 |
| Q2 | 远程模式期间，本机专属按钮（打开文件位置）与外部通道本机路径对所有请求关闭；接受吗？ | **六月问「专属功能指哪些」**——已列清单（文件面板「打开（系统默认软件）」「打开文件位置」、右侧栏「打开工作区」、`/api/health.local` 置灰、`/api/ext/me` 的 `files.root`；不含聊天/上传/看图）。其余默认：接受 |
| Q3 | 远程模式继续复用同一把 LAN 令牌，不另发第二把？ | 默认已接受：复用；轮换一处两边都失效 |
| Q4 | 云端 frp 控制口与 token/TLS 这轮由谁配？ | 默认已接受：我出部署步骤与配置文件，六月在云服务器上落；PodChat 这轮只改仓库代码与文档 |
| Q5 | frpc 要不要切换成 HTTP 类型？ | 默认已接受：不必需；Caddy → 127.0.0.1:1967 的 TCP 形态即可，TLS 在 Caddy，1967 只绑回环 |
| Q6 | 远程域名上的 `/api/ext/*` 直接 403（只允许本机 Host 调用），接受吗？ | 默认已接受：公网只开放 Web UI；本机 DSH 插件照旧 |

## 7. 变更记录

- v1（2026-12-18 22:45）：初稿。现状经实机取证（frpc.toml 为 TCP 隧道、当前 lan.enabled=1、无令牌 Host=localhost 经隧道 200）；25 条验收计划；开放问题 Q1~Q5。
- v2（2026-12-18 22:52）：首轮评审（小克 / 小嘎 / 小白）后改。
  - 收：鉴权三处收口到共享 helper（§3.5、§0.2「需要令牌的范围 / 令牌验证」）；单行 JSON `remote.access` 替代两键 + 同步写库换快照（§3.2、§4）；`enabled` 与 `active` 分开并加 `problem`（§3.2、§3.9、R22）；远程模式不认 `?token=`（§0.2、§3.5、§3.6、R07）；WS 失败计入 remote 桶（§3.7、R24、R27）；轮换令牌 / 远程状态变化时主动 `dropAllWs()`（§0.2、§3.5、R26）；远程 Host 的 `/api/ext/*` 一律 403（§0.2、§3.4、§3.8、R18）；验收补 `Origin: null`、大小写、`:443`、X-Forwarded-Host、无 Origin 无凭证、WS 失效（§3.3/§3.4、R11~R14、R26）；手测把真 Caddy/frp/TLS 链路列为实施后必做（§5 末、§3.11）。
  - 不收：首期只做服务端、UI / 热生效 / 限流后置（三人中的切半建议）。理由：安全面（回环强制令牌、本机专属关闭、Host/Origin 收口）与用户可见开关一起才是可交付的最小闭环；热生效的并发风险已由单行原子写 + 同步换快照 + 关 WS 消掉。
  - 新增 §3.11 边界（vault 口令仍经云端可见、Secure 是浏览器属性、令牌即你）。
  - 验收 25 → 27 项（新增 R26/R27；R07/R11/R12/R13/R14/R18/R22/R24 同步加断言）；开放问题 5 → 6（新增 Q6 外部通道默认拒绝）。
- v2.1（2026-12-18 22:53）：对账轮 3/3「能」，阻塞项 0。只改 §3.5 WS 行：直接调用 `needsToken('/api/health')`（小克非阻塞建议），不改行为；状态行改成「评审已收 · 待六月点头」。
- v3（2026-12-18 23:08，搁置）：六月对 Q1 选「走 VPN」，Q2 问「专属功能指哪些」，其余默认。走 VPN 后访问源是 VPN 私有网段 IP、不是回环，现有局域网模式（`lan.enabled=1`、令牌、Host 私网字面 IP）已覆盖，不需要本稿的远程访问模式。**本稿不实施、不写代码**；留档。专属功能清单与 VPN 口径见答复。
- v4（2026-12-18 23:21，定稿并实施）：六月补充「手机可能要挂 VPN 连谷歌，所以走 VPN 比较麻烦」→ 撤回 Tailscale；问「能直接通过 IP 访问吗，因为这个可能是暂时的」→ 定 **公网 IP 直连 + Caddy Let's Encrypt IP 证书（shortlived）+ frp**，不买域名；23:56 回「开工吧」。§0.2「TLS」、§3.1 的域名改成 IP 口径（代码/test 里的 `podchat.test` 只是验收夹具）。Q1 记为已定，Q2 给出专属功能清单，Q3~Q6 默认接受。实施记录见 §8。

## 8. 实施记录（v1.12.0-remote.1，2026-12-18）

- 新增 `core/remote.ts`（`remote.access` 单行 JSON、`normalizeRemoteOrigin`、`bootRemoteAccess`、`updateRemoteAccess`、`remoteActive/remoteOrigin/remoteHost/isRemoteHostHeader/getRemoteStatus`）与 `api/access.ts`（`needsToken`、`loopbackFree`、`hostAllowed`、`originAllowed`、`tokenFromRequest`、`checkCredential`、`verifyCredentialWithLimit`、`verifyBodyToken`、`tokenCookieHeader`、`isExtPath`）。
- 改：`api/app.ts`、`api/ws.ts`（含 `dropAllWs()`）、`api/routes/lan.ts`（+`GET/PUT /api/remote`，`/api/lan/auth` 走共享验证与 remote 桶、Secure cookie、轮换关 WS）、`api/routes/shared.ts`（`mockDisabled`、`localOnlyReason`）、`api/routes/system.ts`（`/api/health.local`）、`api/ext.ts`（`canExposeRoot` 加 `!remoteActive()`；`isExtPath` 移入 access.ts）、`main.ts`（启动 `bootRemoteAccess`）；前端 `lib/api.ts`（`RemoteAccessState`、`api.remote/setRemote`）、`SecurityTab.tsx`（`RemoteSection`）、`App.tsx`（令牌卡文案不再限定局域网）。
- 守卫：routes snapshot 147→149（`GET/PUT /api/remote`）；settings-decls 53→54（`RemoteSection`）；`accept-remote` 27 项并入 `lib/suites.mjs`。版本 1.12.0-remote.1（三处）；schema 不变 v14。
