# v1.5.1 · 外部 key 的三件（409 闸门 / 界面接住 / 清单默认过滤）+ 取钥匙脚本

> 发布：2026-12-06 · schema 仍 v12（**不动 schema**）· 全量 **123 套 / 4141 项**
> 需求方原话（2026-12-06）：
> 「外部 agent 拿 key 的方式 —— 换个 agent / 换台机器就找不到 key，于是每次新会话都可能顺手再发一把，钥匙列表越堆越长」
> 「1.5.1和1.6都写进稿吧，到时候排期分开做就行了」（→ 1.6 分档计价另行排期）
> by 知理 · 生成于 2026-12-06 17:10

---

## 0. 一句话

钥匙不再「越堆越多」：同一个外部 agent 已有未撤销的钥匙时，再发要显式 `force`（默认 409），
界面上把已有那几把摆出来给一条出路；列表默认只显示活的；外部 agent 自己也能从 `me` 查到能不能建群；
本机换会话/换目录拿钥匙有了一条命令。**不动 schema。**

---

## 1. 起因：不是忘了撤销，是「再发一把」比「找回来」便宜

2026-12-06 实测活库（`GET /api/external/keys`）：

```
total=9   live=2   revoked=7   全部挂在同一个外部 agent 上
```

9 把里 7 把是已撤销的，界面全都画出来（只把透明度降到 0.55）—— 那一屏 78% 是噪音。
根因是 key 属于「集成」而不属于 agent：明文只在创建时出现一次，换个会话就找不到，于是又发一把。

---

## 2. 做了什么

### 2.1 `POST /api/external/keys` 加 409 闸门

- 同一 agent 已有未撤销的钥匙时，不带 `force:true` → **409 `EXT_KEY_EXISTS`**，
  回执只带前缀、备注、创建与最近使用时间（**不回明文、不回 hash**）。
- 带 `force:true` → 照旧发一把，回执多 `forced:true`；**旧的不自动撤销**（撤销是破坏性动作，得人点）。
- 判重与插入在同一个同步段（中间不隔 `await`），所以同一 agent 的并发请求里恰好一个成功、一个 409。
- 撤销过的 key 不算「已有」——撤销后再发正常 200。

### 2.2 前端接住 409

- 新增 `apps/web/src/lib/extkeys.ts`：`pickKeyConflict` / `visibleKeys` / `revokedCount`（纯函数）。
- 新增 `KeyConflictPanel`：409 时列出已有钥匙（前缀 + 备注 + 最近使用），给一个「仍要新建（旧的不撤销）」。
- 新增 `KeyList` / `RevokedToggle`：列表默认只显示未撤销的，勾上「显示已撤销（N）」才看全。
  后端接口不变（`GET /api/external/keys` 仍返回全量，审计与排查要看得见）。

### 2.3 `GET /api/ext/me` 自报结构口状态

`channel` 增加 `structureActions` 与 `chatCreatePerDay`，与 `GET /api/external/settings` 同源。
以前外部 agent 查不到自己能不能建群，只能试一次吃 403 `EXT_STRUCTURE_OFF`。

### 2.4 本机取钥匙：`scripts/podchat-ext-key.mjs`

```
node scripts/podchat-ext-key.mjs            # 前缀 + 来源（不打明文）
node scripts/podchat-ext-key.mjs --print    # 完整明文
node scripts/podchat-ext-key.mjs --json     # { key, prefix, source }
node scripts/podchat-ext-key.mjs --check    # 带它调 GET /api/ext/me
```

取值顺序：环境变量 `PODCHAT_EXT_KEY` → `<homedir>/.dsh/.credentials.yaml` 的 `refs.PODCHAT_EXT_KEY`。
`<homedir>` 走 `os.homedir()`（Windows 下读 `USERPROFILE`）。文档见 `docs/reference/EXTERNAL-API.md` §0.1。

### 2.5 文档

`EXTERNAL-API.md`：`me` 示例补 `admin` / `structureActions` / `chatCreatePerDay`，加 §0.1「本机取钥匙」。
`HANDOFF.md` §0：下一步指向仓库 `todo/TODO.md`（原来指的是 `~/.dsh/.../TODO.md`，那份 12-03 之后没再更新）。
`todo/TODO.md`：清掉 v1.5.0 已做完的两条陈条目。

---

## 3. 验收

- 新增 `accept-ext-keys` **28 项**：409 闸门（连发 / force / 撤销后 / 不同 agent / 不泄露 / **并发恰好一 200 一 409** / 重启后仍生效）、
  冲突面板与列表的真渲染、`revokedAt === 0` 阴性、取钥匙脚本（默认不打明文 / `--json` / `--print` / 无凭据报错 / `--help`）。
- `accept-ext-chats` 41 → **45**：`me` 自报 `structureActions` 开/关与设置一致、`chatCreatePerDay` 跟随、阴性不泄露。
- `accept-ext-admin` 27/27、`accept-external` 65/65（后者两处「同 agent 发第二把」改成显式 `force`）。
- 全量 **123 套 / 4141 项全绿**，`accept-count` 对账 0。
- **变异必红**：把 `visibleKeys` 的 `revokedAt == null` 改成 `!k.revokedAt` → `revokedAt === 0` 那条立刻红（已实跑验证）；
  409 闸门在实现前那次跑里，连发/并发/重启三条全红。
- 现场手测：`node scripts/podchat-ext-key.mjs --check` 打到活服务，身份与通道字段正确；
  对活库那个有 2 把活钥匙的 agent 直接 POST → 409，钥匙总数仍 9（没有多发）。

---

## 4. 升级提示

- **行为变化**：脚本/别的机器如果靠「反复发钥匙」拿新 key，现在会收到 409 —— 加 `force:true`，或先撤销旧的。
- 界面上「钥匙」那屏默认看不到已撤销的了；要看去勾「显示已撤销（N）」。
- 没有 schema 变化；老库直接开。回滚到 v1.5.0 也不需要动库（多出来的 `channel` 字段旧前端不认，无影响）。

## 5. 这版没验过的

- 「仍要新建」按钮没做真点击（渲染断言验的是面板画对了，点击进人工清单）。
- `--check` 只在本机 2333 试过；别的端口要用 `PODCHAT_BASE` 覆盖。
- 手机端「显示已撤销」的排布没手测。