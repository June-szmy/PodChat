# 源码摘录 · 2026-11-26 晚（给评审看，只读）

> 用途：评审只能读 `extra/docs/`（= 本 `docs/` 目录），读不到 `apps/` 下的源码。
> 前两轮它们都只能按我的描述推，写「未核实现」。这份把**这一轮真正相关的那几段源码原样贴出来**，
> 以后评审可以直接引用行号。
>
> ★ 这些是**摘录**，不是全文。行号是本文件里的行号，**不是源码文件的行号**（源码行号写在每段的标题里）。
>
---

## 1. `apps/server/src/core/ulid.ts`（全文 51 行，这里贴 16-43 行）

```ts
// 源码行号 16-43
export function ulid(now: number = Date.now()): string {
  let timeChars = '';
  let t = now;
  for (let i = 9; i >= 0; i--) {
    timeChars = ENC[t % 32] + timeChars;
    t = Math.floor(t / 32);
  }

  let rand: number[];
  if (now === lastTime) {
    // 同毫秒内单调递增
    rand = lastRand.slice();
    let i = rand.length - 1;
    while (i >= 0) {
      if ((rand[i] as number) < 31) {
        rand[i] = (rand[i] as number) + 1;
        break;
      }
      rand[i] = 0;
      i--;
    }
  } else {
    rand = Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b & 31);
    lastTime = now;
  }
  lastRand = rand;
  return timeChars + rand.map((n) => ENC[n]).join('');
}
```

`ENC` 是 Crockford base32：`0123456789ABCDEFGHJKMNPQRSTVWXYZ`（ASCII 升序）。

**★ 我实测查到的一个真问题（不是推测，是跑出来的）**：

```
全 Z 的 rand 串 : ZZZZZZZZZZZZZZZZZZ
+1 之后         : 000000000000000000
字典序还更大吗? : ★ 不是 —— 回绕了，序反了
```

进位的 `while` 循环**没有溢出保护**：16 位全是 31 时逐位 +1 会**回绕到全 0**。
概率 1/2^80，但它是个真错误。

**★ 另外两个前提（评审提的，我核过）**：

- **时钟回拨**：`ulid(now)` 用 `now === lastTime` 判定。回拨后 `now < lastTime`，走 else 分支**重新随机** → 序错。
- **大小写**：我搜过全库，`toLowerCase` 只出现在 `files.ts` 和 `publish.ts` 的**路径/名字**上，**没有对 id 用过**。

---

## 2. `apps/server/src/core/repo.ts` 的 `deleteChat()`（源码 378-386 行）

```ts
// 源码行号 378-386
export function deleteChat(id: string): void {
  const db = getDb();
  db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE chat_id = ?)').run(id);
  db.prepare('DELETE FROM messages WHERE chat_id = ?').run(id);
  db.prepare('DELETE FROM sessions WHERE chat_id = ?').run(id);
  db.prepare('DELETE FROM chat_members WHERE chat_id = ?').run(id);
  db.prepare('DELETE FROM cursors WHERE chat_id = ?').run(id);
  db.prepare('DELETE FROM chats WHERE id = ?').run(id);
}
```

**三个问题：**

1. **没有事务**。六条 DELETE 中途崩了就留半截（`fileindex.ts:63` 和 `repo.ts:653` 都有 `BEGIN IMMEDIATE` 的先例，这里没有）。
2. **漏了 `reflect_state`** —— 实测 live 库 136 行里有 **117 行孤儿**。
3. **漏了 `sticker_windows`？**（路由那边是单独调 `dropStickerWindow()`，不在函数里 —— 见 §5）

---

## 3. `apps/server/src/core/repo.ts` 的 `deleteAgent()`（源码 207-210 行）

```ts
// 源码行号 207-210
export function deleteAgent(id: string): void {
  getDb().prepare('DELETE FROM agents WHERE id = ?').run(id);
  getDb().prepare('DELETE FROM chat_members WHERE member_id = ?').run(id);
}
```

**实测后果（live 库）**：

| 表 | 孤儿行数 | 说明 |
|---|---|---|
| `memories`（owner_kind='agent'） | **117** | agent 删了，它学到的长期记忆还在 |
| `messages`（sender_kind='agent'） | **102** | 全是 `kind='pass'` |

★ 而且 `chat_members` 被清之后，那个 chat 会变成「**没有成员的会话**」，
之后的 `pass` 行还继续往里写 —— 这是那 102 条孤儿消息的**起因**。

---

## 4. `apps/server/src/core/repo.ts` 的 `appendMessage()`（源码 633-686 行）

> ★ 名字是 `appendMessage` 不是 `insertMessage`（我前面口误了两轮，评审也一直跟着我叫错）。

```ts
// 源码行号 633 起（签名跨多行，这里只贴关键部分）
export function appendMessage(input: {
  chatId: string;
  sessionId: string;
  senderKind: 'user' | 'agent' | 'system';
  senderId: string | null;
  kind: string;
  status?: string;
  attemptIdx?: number;
  body: MessageBody;
  usage?: Usage | null;
  id?: string;
  pickJson?: string | null;
  pickReason?: string | null;
}): Message {
  const db = getDb();
  const id = input.id || ulid();
  const seq = nextSeq(input.chatId);
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted,pick_json,pick_reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    ).run(...);
    if (indexable(input.kind, input.body.text)) {
      db.prepare('INSERT INTO messages_fts (rowid, text) VALUES ((SELECT rowid FROM messages WHERE id = ?), ?)').run(id, input.body.text);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  touchChat(input.chatId);
  return getMessage(id)!;
}
```

**★ 关键：它完全不校验 `chatId` 存不存在。**
`touchChat()`（源码 374-376 行）是 `UPDATE chats SET updated_at=? WHERE id=?` ——
**chat 不存在时是 0 行的空操作，不报错**。

所以「往一个已经不存在的 chat 写消息」在整个链路上**没有任何一处会拦**。

---

## 5. `apps/server/src/api/routes.ts` 的 `DELETE /api/chats/:id`（源码 1090-1095 行）

```ts
// 源码行号 1090-1095
app.delete<{ Params: { id: string } }>('/api/chats/:id', async (req) => {
  deleteChat(req.params.id);
  // ★ v0.13.2：群没了，它那份表情窗口快照也一起清掉（免得设置里攒一堆孤儿键）
  dropStickerWindow(req.params.id);
  return { ok: true };
});
```

★ 表情窗口那件事**是单独调的**，说明「删 chat 要清几张表」这件事本来就是散的。

---

## 6. `apps/server/src/core/reflect.ts` 的 `reflect()` 签名与调用点

```ts
// 源码行号 136
export async function reflect(chatId: string, agentId?: string): Promise<ReflectResult>
```

**四个调用点（全库就这四处 —— ★ v5 更正：第三轮起我一直写「三处」，是错的，表里本来就是四行）**：

| 位置 | 源码行 | 谁在调 | 语义 |
|---|---|---|---|
| `orchestrator.ts` | 819 | 每轮结束、`shouldReflect()` 判 true | **自动** |
| `routes.ts` | 1391 | `PUT /api/sessions/:id/archive`（归档） | **归档兜底** |
| `routes.ts` | 1419 | `POST /api/sessions/:id/archive`（也有一个归档路由） | **归档兜底** |
| `routes.ts` | 2720 | `POST /api/chats/:id/reflect` | **手动** |

★ 注意：**三条路都进同一个 `reflect()`**，函数签名里**没有来源参数**。
这就是「关掉自动反思」和「手动仍能跑」这两个需求打架的地方（千问抓的）。

---

## 7. `apps/server/src/db/schema.sql` 的 `chats` 表（源码 62-73 行）

```sql
-- 源码行号 62-73
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- dm | group
  title TEXT,
  avatar_blob TEXT,
  avatar_thumb_blob TEXT,
  rules_json TEXT,
  shared_memory_json TEXT,
  pinned_json TEXT,
  archived INTEGER DEFAULT 0,
  created_at INTEGER, updated_at INTEGER
);
```

★ `id TEXT PRIMARY KEY` —— **`rowid` 是隐式的**（不是 `INTEGER PRIMARY KEY`），
所以小克说的「VACUUM 可能重排 rowid」成立。

---

## 8. 外键实测（live 库）

```
PRAGMA foreign_keys = 1
messages        （无 FK）
sessions        chat_id->chats.id ON DELETE CASCADE
chat_members    （无 FK）
cursors         （无 FK）
reflect_state   （无 FK）
```

★ **只有 `sessions` 有级联**。`messages` / `chat_members` / `cursors` / `reflect_state` **全都没有 FK** ——
所以「删 chat 靠数据库自动清」这件事在当前 schema 下**根本不成立**，全靠 `deleteChat()` 手写那六条。

---

## 9. 孤儿实测数据（2026-11-26 20:40 快照）

```
live 库（2333，data/app.db）
  messages        孤儿 102 行（全部 kind='pass'，sender 是两个已被删除的 agent）
  cursors         孤儿 4 行
  reflect_state   孤儿 117 行（总 136 行）
  messages_fts    孤儿 0 行

tmp/real-chain-data（2341 那个隔离实例自己的库）
  messages        孤儿 94 行
```

**那 13 条还在长**（同一个孤儿 chat，从 11-26 02:46 一直写到 18:50）：

```
seq= 1  11-26 02:46:14     seq= 8  11-26 16:26:18
seq= 2  11-26 02:59:21     seq= 9  11-26 18:02:34
seq= 3  11-26 07:49:31     seq=10  11-26 18:13:49
seq= 4  11-26 08:09:03     seq=11  11-26 18:26:53
seq= 5  11-26 09:14:31     seq=12  11-26 18:41:41
seq= 6  11-26 13:00:30     seq=13  11-26 18:50:51
seq= 7  11-26 13:11:17
```

★★ v5 更正：**这不是「活进程在持续写」** —— 那是验收脚本 `accept-p1b.mjs` 写进了 live 库（见 §11）。原判断错了，保留原文在此以便对照。

---

## 10. ★ v5 新增：`memory.ts` 里所有读 `superseded_by` 的地方（第三轮 4:0 要求补的）

### 10.1 全库 grep 结果（32 处命中，按「怎么用」分两类）

```ts
// ---- 过滤类（IS NULL / IS NOT NULL）—— 塞哨兵串完全安全 ----
routes.ts:2630      WHERE ... AND superseded_by IS NULL AND text LIKE ?      // purge 只挑活着的
db/index.ts:395     WHERE tier='L3_core' AND block='user' AND superseded_by IS NULL
context.ts:912      SELECT COUNT(*) ... AND superseded_by IS NULL          // 上下文里「有几条记忆」
memory.ts:113/140/183/204/360/361/506/530/581/759   ... AND superseded_by IS NULL
memory.ts:353/354   SELECT COUNT(*) ... AND superseded_by IS NOT NULL      // countForgotten
```

### 10.2 **指针类的真相：版本链不在 `superseded_by` 上**

```ts
// memory.ts:297-312 —— supersedeMemory
export function supersedeMemory(oldId: string, newId: string, reason = ''): { ok: boolean; error?: string } {
  db.prepare('INSERT INTO memory_revisions (memory_id,before,after,reason,at) VALUES (?,?,?,?,?)').run(
    oldId, row.text, `→ ${newId}`, `supersede: ${reason}`, now,   // ★ 版本链写进 memory_revisions
  );
  db.prepare('UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?').run(newId, now, oldId);
  db.prepare('DELETE FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)').run(oldId);
  return { ok: true };
}
```

★ 版本链的**权威记录**是 `memory_revisions`（`memory_id` 指被改的那条，`after` 里写 `→ 新id`）。
`superseded_by` 只是「这条还活着吗」的**状态位**，全库**没有任何一处**拿它去 join / 查表 / 跟链。

### 10.3 live 库实测：它本来就是个哨兵位

```
__forgotten__                 179 行   （memory.ts:285 forgetMemory 写的）
deleted:test-contamination      4 行   （早期清理脚本写的）
migrated:v0.11                  1 行   （db/index.ts:424 迁移写的）
（真 ULID 形态的值：0 行）
```

→ `'__agent_deleted__'` 是**第四种**，同族，不是新发明。

### 10.4 抽屉到底怎么列的（这决定 §7.3 C 的承诺）

```ts
// routes.ts:2602-2611 —— GET /api/agents/:id/memories（记忆抽屉的数据源）
const { listMemories, countForgotten } = await import('../core/memory.js');
return { memories: listMemories('agent', agent.id, tier), forgotten: countForgotten('agent', agent.id, tier) };

// memory.ts:358-364
export function listMemories(ownerKind, ownerId, tier?) {
  const sql = tier
    ? "SELECT * FROM memories WHERE owner_kind=? AND owner_id=? AND tier=? AND superseded_by IS NULL ORDER BY updated_at DESC"
    : "SELECT * FROM memories WHERE owner_kind=? AND owner_id=? AND superseded_by IS NULL ORDER BY updated_at DESC";
  ...
}
```

★ **抽屉只列 `superseded_by IS NULL`**。所以标了哨兵之后：
**检索不到、抽屉不显示、行还在库里**（可用 `scripts/restore-agent-memories.mjs` 原地恢复）。
v4 §7.3 写「抽屉里能看见也能手动删」是**错的**，v5 §0.3 #14 已改。
★ 另外：`getAgent(ownerId)` 返回 null 时抽屉接口直接 404 —— agent 都被删了，抽屉本来就进不去。

---

## 11. ★ v5 新增：测试隔离洞（孤儿消息的真正来源）

```ts
// scripts/accept-p1b.mjs:174-188 —— 问题就在这三行
const { getDb } = await import('../apps/server/src/db/index.ts').catch(() => ({ getDb: null }));
const { appendMessage, visibleMessages, searchMessages } = await import('../apps/server/src/core/repo.ts').catch(() => ({}));
if (appendMessage && visibleMessages && searchMessages) {
  getDb();                                    // ★ 没设 process.env.DATA_DIR → 落到 live 的 data/app.db
  const sessionRow = await api(`/api/chats/${chat.id}/sessions`);   // chat.id 来自隔离实例
  const passMsg = appendMessage({
    chatId: chat.id,                          // ★ live 里没有这个 chat
    sessionId: sessionRow.body[0].id,
    ...
    body: { text: '[pass] 这话题我不接' },
  });
```

**为什么是 live**：`config.ts:53-57`

```ts
export function dataDir(): string {
  const raw = process.env.DATA_DIR;
  if (!raw) return path.join(appRoot(), 'data');     // ★ 没设就是仓库根的 data/
  return path.isAbsolute(raw) ? raw : path.resolve(appRoot(), raw);
}
```

**复现记录（2026-11-26 22:12）**

```
跑之前 live：messages 1371 条 / 孤儿 103 行
跑一次 node tsx scripts/accept-p1b.mjs      → 24/24 通过
跑之后 live：messages 1372 条 / 孤儿 104 行
新增那条：{"text":"[pass] 这话题我不接"}  chat_id=01M89V2E…(live 无此 chat)
```

**同一毛病的脚本（进程内 import 服务端模块 + 没设 DATA_DIR）：★ 逐个重数 = 15 个（v7 更正 v5 写错的 14）**
`accept-attachments` / `accept-continue` / `accept-epoch` / `accept-handoff` / `accept-memory-rules` /
`accept-p1b`（★已确认写 live）/ `accept-p2a` / `accept-provenance` / `accept-safemode` /
`accept-sticker-cache` / `accept-sticker-norm` / `accept-stickers` / `accept-strategy-edges` /
`accept-truncation` / `accept-ui-layout`

---

by 知理 · 2026-11-26 20:55（v5 补 §10 / §11 于 22:25）
