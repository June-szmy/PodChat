> ★ **2026-12-02：源码已挪到 `backups\shelved-20261129-v0.23.0\`**（8 个 .ts/.tsx/.css），本文件留在 docs 只作说明。
> ★ 2026-11-29 20:0x：六月说「把这小改动和 v0.23 一起做吧」，分组已**恢复进主干并上线（v0.23.0，96 套 / 3409 项全绿）**。
> 本目录只作历史留存，**不要再按下面的步骤恢复**（会覆盖新代码）。

# v0.23.0（表情分组）暂停时的代码存档 · 已恢复

> 2026-11-29 19:2x：六月说「0.23 先暂停一下吧」——先解决面板看不清的问题。
> 这里放的是**已经写了一部分**的分组代码，恢复时照着下面的清单贴回去即可。
> by 知理 · 2026-11-29

## 存档里有什么

源码在 `backups\shelved-20261129-v0.23.0\`：

| 文件 | 当时的状态 |
|---|---|
| `stickergroups.ts` | 新增文件：`settings['stickers.layout']` 的读写、归一化、rev 乐观并发 |
| `stickers.ts` | 顺序 helper 已改成从 layout 拍平（`readStickerOrder` / `writeStickerOrder` / `unshiftStickerOrder` / `pruneStickerOrder`）+ `createSticker` 收 `groupId` |
| `routes.ts` | `GET /api/stickers` 返回 `layout`；`PUT /api/stickers/layout`；`POST` 收 `groupId` |
| `api.ts` | 前端 `saveStickerLayout` / `stickers()` 带 layout / `createSticker` 带 groupId |
| `StickerPicker.tsx` / `.module.css` | 分组标签条（全部 / 默认 / 自建组） |
| `StickerTab.tsx` / `.module.css` | 左边一列分组、右边网格、组内拖动、「移到…」菜单、删组回默认 |

## 当时线上是什么（2026-11-29 的 v0.22.3，不是现状）

- **v0.22.3**：没有分组。`stickers.ts` 用老的 `settings['stickers.order']`，`/api/stickers` 不返回 layout，
  设置页走「单组降级」（组列隐藏、排序仍走 `/api/stickers/order`）—— 行为跟 v0.22.x 一致。
- `stickergroups.ts` 还在源码里，但**没有任何地方 import**（打包不会带上）。

## 恢复步骤（历史步骤，已不适用）

1. 把 `backups\shelved-20261129-v0.23.0\stickergroups.ts` 拷回 `apps/server/src/core/`。
2. `stickers.ts`：用存档那份（它 import 了 layout 的 helper）。
3. `routes.ts`：把 `PUT /api/stickers/layout` 加回去、`GET` 加 `layout`、`POST` 的 `groupId` 透传
   （存档那份是 0.23 的完整版；注意别把 0.22.3 之后别的改动覆盖掉）。
4. 前端：存档里的 `StickerPicker*` / `StickerTab*` / `api.ts` 把分组 UI 装回来；
   **同时把 `StickerTab.load()` 里的「单组降级」兜底删掉**（那段是为了 0.23 暂停才加的）。
5. 补 `accept-sticker-groups` 套件（方案 §3.5 的 27 项），跑全套。

## 还差什么（当时没做完的）

- 服务端 layout 的验收套件（一项都没写）
- `accept-sticker-order` 里「pinned = order 前 10」那几条要跟着 layout 改
- 设置页分组 UI 的浏览器手测
