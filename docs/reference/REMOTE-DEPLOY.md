# 远程访问部署（公网 IP + Caddy IP 证书 + frp）

> by 知理 · 2026-12-19 · 对应 v1.12.0-remote.1 远程访问模式（`remote` 自用分支；工作目录 `D:\PodChat-remote`；主线 `D:\PodChat` 在 `main` v1.12.0，不含远程）
> 拓扑：手机 → `https://34.84.231.214`（443）→ 云服务器 Caddy（Let's Encrypt IP 证书）→ `127.0.0.1:1967`（frps）→ frp 隧道 → 家里 `frpc` → `127.0.0.1:22303`（PodChat）
> 当前状态（2026-12-19 02:20 已部署）：Caddy 2.11.9 + frps + 本机 frpc 已按本文件 §1~§4 配好，PodChat 已启用 `https://34.84.231.214`；HTTPS / WSS / Secure cookie 已实测。真手机手测已通过（六月 2026-12-19 反馈：手机远程能用了）。下面 §1~§4 留作复现步骤，实做记录见 §7。

## 0. 前置条件

- 云服务器公网 IPv4 = `34.84.231.214`（固定，停机后可能变；变了要在 PodChat 设置里改 origin）。
- 云服务器安全组 / 防火墙放行 TCP **80、443**（Let's Encrypt 验证与 HTTPS）。**不要**放行 1967；7000 只留给你家出口 IP 或至少加 token + TLS。
- Caddy **≥ 2.11.4**（IP 地址证书需要；用官方 apt 源 / 官方二进制最新版）。Let's Encrypt 的 IP 证书 2026-01 起 GA，`shortlived` profile 约 6 天，Caddy 自动续期（Let's Encrypt 官方公告：https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability ）。
- Windows 本机 frp 在 `G:\frp\`（`frpc.exe` 0.72.1），配置 `G:\frp\frpc.toml`。

## 1. 云端 frps（只把代理监听绑回环）

`/opt/frp/frps.toml`（示意；token 自己生成一个 ≥32 字节随机串，别写进文档/仓库）：

```toml
bindAddr = "0.0.0.0"
bindPort = 7000
proxyBindAddr = "127.0.0.1"

auth.method = "token"
auth.token = "<随机 token>"

transport.tls.force = true
```

- `proxyBindAddr = "127.0.0.1"` 让 **TCP 代理端口 1967 只监听回环**，公网只能经过 Caddy 进来（0.72.1 支持；`gofrp.org/zh-cn/docs/reference/server-configures/`）。
- `transport.tls.force = true` 要求 frpc 用 TLS（frpc 默认启用）；`auth.token` 防止 7000 被任意客户端注册代理。
- 改完重启：`sudo systemctl restart frps`（若当前不是 systemd 服务，先按实际启动方式重启；用 `ss -ltnp | grep -E '7000|1967'` 看 1967 只绑 `127.0.0.1`）。
- 防火墙 / 安全组：关闭 1967 的公网规则；7000 尽量限制来源 IP。

## 2. 云端 Caddy（Let's Encrypt IP 证书 + 反代到 frps）

`/etc/caddy/Caddyfile`：

```
34.84.231.214 {
    tls {
        issuer acme {
            profile shortlived
        }
    }
    reverse_proxy 127.0.0.1:1967
}
```

- 用官方源装 Caddy（Debian/Ubuntu，参考 https://caddyserver.com/docs/install ；二进制 `caddy` 也行，版本 ≥ 2.11.4）。
- `sudo caddy validate --config /etc/caddy/Caddyfile` → `sudo systemctl reload caddy`（首次可 `restart`）。
- 证书首次签发要 80/443 可达；`sudo journalctl -u caddy -n 50` 可见 ACME 日志。验证：`curl -I https://34.84.231.214`（此时 frpc 还没起来会 502，正常）。
- 80 → 443 由 Caddy 自动处理；上传体 32MB 由 PodChat 限制，Caddy 默认无上限、不需要额外配置。

## 3. 本机 frpc（改配置后恢复启动）

`G:\frp\frpc.toml`：

```toml
serverAddr = "34.84.231.214"
serverPort = 7000
auth.method = "token"
auth.token = "<与云端相同的 token>"

[[proxies]]
name = "podchat-web"
type = "tcp"
localIP = "127.0.0.1"
localPort = 22303
remotePort = 1967
```

- 改前备份 `G:\frp\frpc.toml`。当前那台机器上 frpc 不是服务，是 `run.ps1` 里前台跑的 `frpc.exe -c .\frpc.toml`；改完用 `run.ps1` 或 `Start-Process .\frpc.exe -ArgumentList '-c','.\frpc.toml' -WorkingDirectory G:\frp` 起。本次止血时已经停掉它。
- 重启后确认 1967 在外部不可连：`Test-NetConnection 34.84.231.214 -Port 1967` 应为 False；`https://34.84.231.214/api/health` 经 Caddy 应能到 PodChat。
- 若 Chrome/curl 报证书错误：看 Caddy 日志（IP 证书需 Caddy ≥2.11.4、80/443 都开、IP 是公网可直接访问的地址）。

## 4. PodChat 启用远程模式

- 先 `npm run build` 并重启 `dist/server.js`（v1.12.0-remote.1）；确认 `GET /api/health` = `version 1.12.0-remote.1`。
- 在 `设置 → 安全 → 远程访问（反代 / 隧道）` 填 `https://34.84.231.214` → 启用（热生效，不用重启）。等价 API：
  ```powershell
  $body = @{ enabled = $true; origin = 'https://34.84.231.214' } | ConvertTo-Json
  Invoke-RestMethod -Method Put -Uri 'http://127.0.0.1:22303/api/remote' -ContentType 'application/json' -Body $body
  ```
- 启用后连本机 `127.0.0.1:22303` 都要令牌了（`?token=` 不认）；本机用 `Authorization: Bearer <lan.token>` 或先带令牌打开一次页面拿 cookie。令牌在 `设置 → 安全 → 局域网访问` 处可抄。
- 手机打开 `https://34.84.231.214/#token=<lan.token>`（或在令牌卡里贴令牌），之后走 cookie。

## 5. 手测清单（部署后必做）

1. 手机蜂窝网络（开着 Google VPN 也行）→ `https://34.84.231.214/#token=…` → 能加载、地址栏 `#token=` 被擦掉、刷新自动恢复会话。
2. 发一条消息能收到回复；上传一张图、预览图片；Wi-Fi 切蜂窝后 WS 自动重连。
3. 浏览器 DevTools → Network：WS 是 `wss://34.84.231.214/ws`、状态 101；`/api/lan/auth` 响应 `Set-Cookie` 带 `Secure`；`?token=…` 在远程模式不带 cookie 应 401。
4. `curl -s -o /dev/null -w "%{http_code}" -H "Host: localhost" http://34.84.231.214:1967/api/health` → 应连不上（1967 未公网）；`http://34.84.231.214:1967` 也不可达。
5. 关远程模式 → 同地址 403 `FORBIDDEN_HOST`，本机 127.0.0.1 恢复免令牌。
6. 不要恢复旧的 `http://34.84.231.214:1967` 公网 HTTP 入口（明文）。

## 6. 常见问题

- **Host 403**：`PUT /api/remote` 的 origin 写成 `https://34.84.231.214:443` 会被归一为不带端口；Caddy 要保留原始 Host（上面配置默认保留）。确认访问地址与设置的一致。
- **证书申请失败**：Caddy < 2.11.4 不支持 IP 证书；80/443 未在安全组放行；IP 不固定。看 `journalctl -u caddy`。
- **以后有域名想换 Cloudflare Tunnel**：在设置里改 origin 为新 HTTPS 域名即可，代码不动。

## 7. 本次实做记录（2026-12-19 02:20，by 知理，经 Chrome SSH-in-browser）

- 云服务器：Debian 13 (trixie)，`june971021`（sudo 免密）。Caddy 用官方 Cloudsmith apt 源装的 **2.11.9**，systemd `caddy` enabled/active；frps 是 systemd `frps`（enabled/active），配置 `/opt/frp/frps.toml`。
- 备份：`/etc/caddy/Caddyfile.bak-20261219`、`/etc/caddy/Caddyfile.bak2-20261219`；`/opt/frp/frps.toml.bak-20261219`；本机 `G:\frp\frpc.toml.bak-20261219-remote`。
- `/etc/caddy/Caddyfile`：全局块加了 `default_sni 34.84.231.214`（IP 的 HTTPS 无 SNI，不加会 TLS internal error），站点块 `34.84.231.214 { tls { issuer acme { profile shortlived } } reverse_proxy 127.0.0.1:1967 }`。证书已签发成功：Let's Encrypt，SAN `IP Address:34.84.231.214`，本轮 notAfter `Dec 25 09:20:21 2026 GMT`，Caddy 自动续期。日志 `journalctl -u caddy`。
- `frps.toml` 追加 `proxyBindAddr = "127.0.0.1"`、`transport.tls.force = true`（原 `auth.method/token` 未改，token 不在文档里）。重启后 `ss` 见 `127.0.0.1:1967` 与 `*:7000`；1967 从家里打不开。
- 本机 `G:\frp\frpc.toml`：新增 `auth.method/token`（沿用云端现有 token）与 `transport.tls.enable = true`；proxy 名改为 `podchat-web`，`type=tcp`、`localPort=22303`、`remotePort=1967`。frpc 用 `Start-Process ... -WindowStyle Hidden` 从 `G:\frp` 启动（本轮 pid 25768），日志 `G:\frp\frpc.out.log` / `frpc.err.log`，登录成功并 `start proxy success`。
- PodChat：`remote.access` 已写入本机 `data\app.db`，`enabled=true active=true origin=https://34.84.231.214`；服务从 `D:\PodChat-remote\dist\server.js` 跑 **v1.12.0-remote.1**（schema 14），已重启并解锁 vault。实做验证：HTTPS `/api/health` 无令牌 401、带 Bearer 200（`local:false`）；`/api/lan/required` → `required:true,remote:true`；`POST /api/lan/auth` 200 且 `Set-Cookie … Secure`；`wss://34.84.231.214/ws` 带 cookie+Origin 101 并收到 `hello`，错 scheme / 错 host Origin 403，无凭证 401；`/api/files/open` 403；`/api/__mock__/calls` 404；`https://34.84.231.214/` 200 SPA。
- **真手机手测已通过**（2026-12-19 六月反馈：手机远程能用了）；未打包、没 GitHub release。`frps` 的 7000 仍对公网（已有 token + TLS；token 是旧值且较短，后续可换强随机串或限来源 IP）；本机 frpc 是普通进程不是服务，重启电脑后需重新起（`G:\frp\run.ps1` 或上面的 Start-Process）。

## 8. 令牌找回（本机控制台入口，2026-12-19 补）

远程模式下所有 HTTP 接口都要令牌，所以「去设置页抄令牌」在未登录时是走不通的。取令牌走本机文件系统 / 控制台，不走 HTTP：

- **启动横幅**：远程模式激活时，控制台（`tmp\podchat-remote.out.log`）会直接打印两行带令牌的地址——`本机入口：http://127.0.0.1:<port>/#token=…` 与 `远程入口：https://<origin>/#token=…`。
- **随时查看**：在 `D:\PodChat-remote` 运行 `node scripts/show-token.mjs`（或双击 `show-token.cmd`）。它只读本机 `data/app.db` 的 `settings`（`lan.token`、`remote.access`）并打印令牌 + 本机 / 远程带 `#token=` 的入口，不打开浏览器、不监听端口、不经过 HTTP 鉴权。
- **已登录的设备**：设置 → 安全 → 远程访问 / 局域网访问 里能复制带令牌的地址；令牌卡上的提示也改成指向上面的控制台入口。
- 打开一次带 `#token=` 的地址后，前端把令牌存进 localStorage 并换 30 天 cookie；之后该浏览器不必再贴。

## 9. remote 版默认端口改 22303（2026-12-19）

- `remote` 分支 `apps/server/src/config.ts` 的 `DEFAULT_PORT` 从 2333 改为 **22303**（`PORT` env 仍优先）；主线 `main` 仍是 2333。`scripts/gen-config-doc.mjs` 的 PORT 默认同步并重生 `docs/reference/CONFIG.md`；`scripts/compact-index.mjs`、`scripts/podchat-ext-key.mjs` 的默认端口也改成 22303。
- `G:\frp\frpc.toml` 的 `localPort` 改为 22303，frpc 重启成功；remote 服务（`D:\PodChat-remote\dist\server.js`）改跑 22303。已验证：HTTPS 经 frpc 仍通（无令牌 401、Bearer 200，`port:22303`）；本机 2333 无监听（留给 main 开发）。`show-token.mjs` 默认 22303，只在 `.runtime.json` 写的是 `-remote.` 版本时才信它的端口（两个 worktree 共用同一份 data，main 会把 .runtime.json 写成 2333）。
- DSH 的 `dsh-podchat-ext` 插件 `baseUrl` 曾改 22303；2026-12-19 下午按六月要求改回 **2333**（对日常工作线，见 §10）。

## 10. 2026-12-19 下午：回到 main v1.12.0 跑 2333

- 六月手机实测通过后定：日常用 **main v1.12.0**。`dsh-podchat-ext` 的 `cordis.patch.yml` 的 `baseUrl` 改回 `http://127.0.0.1:2333`；当前宿主里插件配置原本就是 2333，改回后 `podchat_chats` 实测正常。
- 已停掉 22303 的 remote 服务（pid 48552），从 `D:\PodChat\dist\server.js` 起 main v1.12.0 到 2333，vault 已解锁；`/api/health` = 1.12.0 / schema 14；`/api/remote` 404（主线无此功能）；`/api/lan/required` → `required:true, binding:lan`。
- frpc 仍指向 22303（`G:\frp\frpc.toml` localPort=22303）；remote 停着，公网 `https://34.84.231.214/api/health` 现在 502。
- 再要手机远程：同一份 data 不建议两个实例同时跑 —— 先停 2333 的 main 服务，在 `D:\PodChat-remote` 起 `node dist\server.js`（默认 22303），DSH 插件 baseUrl 改 22303 并重启宿主；回主线就反过来（插件改回 2333，起 main 2333，停 remote）。`data` 里 `remote.access` 还开着，remote 一启动就会生效；main 不认识它，无影响。
- 分支未动：main `30d525d` v1.12.0；remote `a0c870d` v1.12.0-remote.1。
