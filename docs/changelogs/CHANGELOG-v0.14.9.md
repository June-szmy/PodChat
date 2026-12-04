# v0.14.9 —— 空闲自动锁改成设置项

> 日期：2026-11-22 19:30 · by 知理
> 影响面：**无 schema 变更**（settings 增一键 `crypto.autolock_minutes`）；`DESIGN v0.14.8 → v0.14.9`；
> 验收 46 套 → **47 套**（新增 `accept-autolock` 32 项）。
> 六月原话：「vault 空闲 30 分钟自动上锁改成设置里可选项吧，分别是 5 分钟、10 分钟、30 分钟、60 分钟、从不上锁」

## 1. 为什么改

`main.ts` 里写死 `30 * 60 * 1000`。这个数没有任何依据，而且它有两个方向都烦人：

- 嫌短的人：离开十分钟回来就被锁，还得重输口令；
- 嫌长的人：默认想更严一点（5 分钟），或者自己在安全的小房间里根本不想被锁（从不上锁）。

它还是**唯一一个「不能配的定时行为」** —— 回复超时（v0.14.7）早就做成设置项了。
顺手也补上一个真实教训：v0.15.0 评审那轮，我因为「空闲 30 分钟已自动锁定」拿到一轮
`status='error'` 的空回复，查了半小时才定位。可配之后至少能把它调到不咬人的档位。

## 2. 改了什么

| 位置 | 改动 |
|---|---|
| `core/autolock.ts`（新） | 五档常量、`parseAutolockMinutes`、`readAutolockMinutes` / `writeAutolockMinutes`、**纯函数 `shouldAutoLock`** |
| `main.ts` | 写死的 30 分钟 → 每 60 秒 tick **现读设置** + 调 `shouldAutoLock`；锁的时候日志写实际档位 |
| `api/routes.ts` | `GET/PUT /api/autolock`（GET 带 `options` 与 `defaultMinutes`，前端下拉直接用） |
| `lib/api.ts` | `api.autolock()` / `api.setAutolock(minutes)` |
| `components/Settings.tsx` | 设置 → 安全 新增「空闲自动锁」下拉（5 / 10 / 30 / 60 分钟 / 从不上锁）+ 保存提示 |

口径：

- **只收五档**：5 / 10 / 30 / 60，`0` = 从不上锁。别的值写进来 **400**；库里被写坏 **读时回落 30**。
- **默认 30**：没配过的人行为和 v0.14.8 之前**完全一样**（这条是刻意的，别为了「新功能」改默认值）。
- **只对口令模式**：`auto` 模式的 KEK 来自 `%APPDATA%\podchat\master.key`，空闲清掉还得重启才能拿回来。
- **改完不用重启**：tick 现读。
- **`0` 不是「立刻锁」**：和 `llm.turn_timeout_ms` 的 0 写法相同、语义不同（那边是运维口径，这边是安全口径）。

## 3. 判据为什么抽成纯函数

```ts
shouldAutoLock({ locked, mode, idleMs, minutes }):
  locked → false          // 已经锁了不重复锁，否则每分钟一条日志
  mode !== 'passphrase' → false
  minutes <= 0 → false    // 从不上锁
  idleMs > minutes*60000  // 严格大于：正好到点不锁，免得在两个 tick 之间抖
```

放纯函数是为了**能被验收直接 import**（和 `timeline` / `toolcards` 一个路子）——
分钟级的真实触发要真等 5 分钟，端到端跑不起；但判据的边界（正好到点、0、已锁、auto 模式）可以逐个钉死。

## 4. 验收：`accept-autolock.mjs`（32 项，全绿）

- 档位：五档常量、默认 30、`'10'` 也认、7 / -5 / 30.5 / `'abc'` / `''` / `null` 全拒
- 判据：5 分钟多 1ms → 锁；**正好 5:00 → 不锁**；4:59 → 不锁；10 小时 + `0` → 不锁；已锁 → 不锁；auto → 不锁
- 接口：GET 默认 30 且带五档；PUT 7 / `'abc'` / 不带字段 → 400；PUT 5 / 0 / 60 → 生效；**重启后仍是 60**
- **接线断言（两条，防「后端支持、界面没接」）**：
  ① `main.ts` 里不再有写死的 `30 * 60 * 1000`，且真的调了 `readAutolockMinutes` / `shouldAutoLock`；
  ② `Settings.tsx` 真的调了 `api.setAutolock`，下拉里有「从不上锁」。

## 5. 边界（写清楚，别当成已验）

- **分钟级的真实触发没有端到端用例**：判据 + 接线都验了，「第 5 分钟真的锁了」没验（要真等 5 分钟）。
  这条写进 `KNOWN-ISSUES`。
- 改档位**不会**让当前的 idle 计时复位：本来已经空闲 40 分钟、把档位从 60 调到 5，下一分钟就会被锁（符合直觉，但值得知道）。
- 「从不上锁」只影响自动锁；`POST /api/lock`（设置页「立即锁定」）照旧随时可用。
- 设置值存在 `settings` 表里，**不进** `crypto.*` 的加密范围（它不是秘密）。
