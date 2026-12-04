# v0.6.2（2026-11-20 下午）：把「说记账其实没记账」那一族修干净

> **DESIGN 没改**（定稿仍是 v0.6.1，`/api/health` 的 `schema.design` 还是 v0.6.1）。
> 这一轮全是**实现修 bug + 补可证伪的断言**，不涉及设计口径变更。
> by 知理 · 生成于 2026-11-20 11:55

---

## 一、起点：KNOWN-ISSUES 第 5 条

> `duplicate` 说 bump 但没 bump —— `hits` 和 `importance` 不变，尽管返回 `action:'bumped'`

原文把原因写成「只改了 routes/tools 的返回，没调 `bumpMemory()`」，这个判断是对的，
但**影响面被低估了**：不是「影响很小」，而是「整套验收里没有任何一条断言看得见它」。

### 复现（先让脚本红，再修）

在 `accept-dedupe` 的 ③ 段加断言，**改代码之前先跑一遍**：

```
[NG] ★ 真记账了：连写两次 → hits 精确 +2（不是嘴上说 bumped） — hits 0 → 0
[NG] ★ 重要性被抬起来了（+0.05 × 2） — importance 0.8 → 0.8
[NG] ★ last_hit_at 被刷新（不是只动了 hits 一个字段） — lastHitAt null → null
[NG] ★ importance 封顶在 1（重复写入不能刷过界） — importance=0.98
[NG] ★ 封顶那条仍然记了 hits — hits=0 action=bumped
```

6 项红，而 ③ 段原来的两条（「不新增条目」「返回 bumped」）**一直是绿的**。
这就是「验收全绿但功能是坏的」的又一个样本 —— 和 v0.6.1 那条「库里没有 ≠ 上下文里没有」是同一个病。

---

## 二、修了什么（三处）

### ① `bumpMemory()` 自己封顶、自己返回新值

`apps/server/src/core/memory.ts`

```ts
// 以前：void，调用方得自己算 Math.min(1, x + 0.05)
export function bumpMemory(memoryId: string, importance?: number): Memory | null {
  const row = ...;
  if (!row) return null;
  const next = Math.min(1, Math.max(0, importance ?? row.importance + DEFAULT_BUMP));
  db.prepare('UPDATE memories SET importance=?, hits=hits+1, last_hit_at=?, updated_at=? WHERE id=?')...;
  return toMemory(...);   // ★ 返回 bump 之后的整条
}
```

- **封顶收进函数**：以前在 `reflect.ts` 里 `Math.min(1, importance + 0.05)` 手算，
  调用方一多就有的算有的不算（`tools.ts` / `routes.ts` 那两条根本不调）。
- **返回 bump 后的整条**：不返回就又是「库里变了、外面看不见」，验收还是验不出来。

### ② 两条 duplicate 路径真的调它，并把新值回给调用方

| 路径 | 文件 | 以前 | 现在 |
|---|---|---|---|
| agent 的 `memory_insert` | `core/tools.ts` | 只 return `{action:'bumped'}` | `bumpMemory()` 后返回 `hits` / `importance`，brief 里也写出来 |
| 手动补录 API `POST /api/agents/:id/memories` | `api/routes.ts` | 同上 | 同上，多返回 `hits` / `importance` |
| 反思写 L3 | `core/reflect.ts` | 调了，但在外面手算封顶 | 调 `bumpMemory(id)`，封顶交给函数 |

### ③ 顺手挖出同族的第二个洞：检索的「命中即记分」也看不见

`retrieve()` 末尾：

```ts
// 以前：只 UPDATE 库，返回的 h.memory 还是记分前的快照
for (const h of top) db.prepare('UPDATE memories SET hits=hits+1, last_hit_at=? WHERE id=?').run(now, h.memory.id);
return top;   // ← hits 恒少 1

// 现在：把记分后的值同步回返回值
for (const h of top) h.memory = { ...h.memory, hits: h.memory.hits + 1, lastHitAt: now };
return top;
```

后果以前是这样的：`memory_search` 工具返回的 `hits` 永远比库里少 1
（agent 自己都判断不出「这条被重复提到过几次」），而「检索命中 +1」这件事
**在任何一个响应里都看不见** —— 又是一条验收验不到的行为。

---

## 三、断言怎么加才「能失败」

在 `accept-dedupe.mjs` ③ 段，把「记账」拆成四条**互相独立**的断言 +
两条阴性/边界，任一条被删掉都会红：

| 断言 | 为什么必须分开 |
|---|---|
| `hits` 精确 `+2`（连写两次） | 只写 `hits > 0` 的话，实现成「第一次记、第二次不记」也绿 |
| `importance` 变大 | 只验 hits 的话，实现成「只加 hits 不加 importance」照样绿 |
| `last_hit_at` 被刷新 | 防止「只动了 hits 一个字段」 |
| 响应里能读到 bump 后的 `hits`/`importance` | 防止「库里对了、外面看不见」——这就是 ③ 的原始 bug 形态 |
| **阴性**：bump 没误伤别的记忆 | 防止「UPDATE 忘了 WHERE id」把全表刷一遍 |
| **边界**：`importance` 封顶 1 | 写 `0.98` 再重复一次，必须停在 `1` 而不是 `1.03` |

⑥⑦ 段另加两条验检索记账：

| 断言 | 抓的是什么 |
|---|---|
| 库里 `hits` +1，**且响应里的值等于库里的值** | 抓「返回记分前快照」那个洞 |
| `last_hit_at > 0` | 排序里的 recency 才有依据 |

---

## 四、结果

| 项 | 修之前 | 修之后 |
|---|---|---|
| `accept-dedupe` | 27 项全绿（但 ③ 段形同虚设） | **36 项全绿** |
| 全套 | 20 套 / 455 项 | **20 套 / 464 项全绿** |
| `memory_search` 的 `hits` | 恒比库里少 1 | 与库里一致 |
| `duplicate` 写入 | 嘴上说 bumped | `hits`/`importance`/`last_hit_at` 真的动 |

**验证顺序**（照这个顺序才认得出「修的是不是真 bug」）：

1. 只加断言、不改代码 → 跑 `accept-dedupe`，看到 6 项 NG（红在正确的地方）
2. 改 `bumpMemory` + 两条路径 → 再跑，36/36 绿
3. `npm run build` + 重启 `dist`（少一步就是跑旧代码）
4. `npm test` 全套 20 套 / 464 项
5. 备份：`backups/podchat-20261120-115524.zip`

---

## 五、这一轮的教训（值得往下带）

1. **「说做了什么」和「真的做了什么」之间，永远差一条断言。**
   第 5 条能在 KNOWN-ISSUES 里躺一整轮，不是因为难修（改动不到 20 行），
   是因为**没有任何一条验收看得见它**。写返回值不算实现，写进库也不算 ——
   要有一条断言同时盯住「库里的值」和「响应里的值」。

2. **同一个病往往不止一处。** 顺着「记账不起作用」往下看，
   立刻发现 `retrieve()` 有同一个形态（改库不改返回值）。
   修 bug 的时候把「同族路径」列一遍，比修完就走划算得多。

3. **封顶这类约束要收进被调函数，别留在调用方。**
   以前 `Math.min(1, ...)` 写在 `reflect.ts` 里，于是新增的调用方天然漏掉；
   收进 `bumpMemory()` 之后，「谁调都不会刷过界」才成立。
