# 源码摘录 · 2026-11-27（给评审看的，不是规格）

> 用途：评审只挂载了 `extra/docs`（**读不到源码**），所以把这两份施工单涉及的
> 「判据所在的那几段」抄出来。**摘录一律以仓库原文为准，编号 `文件:行`**。
> by 知理 · 2026-11-27 03:1x

---

## §1 `apps/web/src/components/ChatList.tsx:228-271`（左栏一行 = 图钉 + 切会话按钮，**没有菜单**）

```tsx
<div key={chat.id} className={styles.row} data-chat-id={chat.id}>
  <button
    className={`${styles.item} ${chat.id === activeChatId ? styles.active : ''}`}
    onClick={() => void selectChat(chat.id)}
  >
    <Avatar agent={agent} chat={chat} size={40} />
    <div className={styles.meta}>
      <div className={styles.row1}>
        <span className={styles.name}>{name}</span>
        <span className={styles.time}>{timeLabel(chat.updated_at)}</span>
      </div>
      <div className={styles.row2}>
        <span className={styles.preview}>{…}</span>
        {unread[chat.id] ? <span className={styles.badge}>{unread[chat.id] > 99 ? '99+' : unread[chat.id]}</span> : null}
      </div>
    </div>
  </button>
  {/* 置顶图钉：.item 的兄弟节点，不嵌在 <button> 里 */}
  <button
    className={`${styles.pin} ${chat.pinned ? styles.pinOn : ''}`}
    aria-label={chat.pinned ? `取消置顶「${name}」` : `置顶「${name}」`}
    aria-pressed={chat.pinned}
    onClick={(e) => { e.stopPropagation(); void togglePin(chat.id, !chat.pinned); }}
  >📌</button>
</div>
```

对照：`onContextMenu` 全仓**只有 2 处**，都在 `MessageBubble.tsx`（`grep -n onContextMenu` 的结果）。
`ChatList.tsx` 里 `Menu|menu|contextmenu|button === 2` **零命中**。

---

## §2 `apps/web/src/components/MessageBubble.tsx:439-456`（气泡拦截）

```tsx
onContextMenu={(e) => {
  if (e.shiftKey) return; // 透传原生
  e.preventDefault();
  const selection = selectedTextIn(bubbleRef.current);
  setMenu({ x: e.clientX, y: e.clientY, selection, acts: messageActions(msg as never, {…}) });
  setActions(false);
}}
```

## §3 `MessageBubble.tsx:731-759`（菜单本体：**固定定位贴鼠标，没有夹边界**）

```tsx
{menu && (
  <>
    <div className={styles.menuOverlay} onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
    <div
      className={styles.menu}
      style={{ left: menu.x, top: menu.y }}        // ← 裸用 clientX/clientY
      role="menu"
      aria-label="消息操作"
      onKeyDown={(e) => { if (e.key === 'Escape') setMenu(null); }}
      tabIndex={-1}
      ref={(el) => el?.focus()}
    >
      {menu.acts.map((a) => (
        <button key={a.id} role="menuitem" disabled={a.disabled} title={a.hint}
          className={`${styles.menuItem} ${a.destructive ? styles.menuItemDanger : ''}`}
          onClick={() => void runAction(a.id, menu.selection)}>{a.label}</button>
      ))}
    </div>
  </>
)}
```

同文件里 `tabIndex|onKeyDown|F10` 的命中：只有上面那个菜单自己的 `tabIndex={-1}` 和 Esc。
**气泡容器没有 `tabIndex`，全仓没有 `F10`、没有 `onTouchStart`、没有 longPress。**

---

## §4 `apps/server/src/db/index.ts:375-377`（版本号无条件回写）

```ts
const row = instance.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: number } | undefined;
if (!row) instance.prepare('INSERT INTO schema_version(version) VALUES(?)').run(SCHEMA_VERSION);
else if (row.version !== SCHEMA_VERSION) instance.prepare('UPDATE schema_version SET version=?').run(SCHEMA_VERSION);
```

## §5 `apps/server/src/db/meta.ts:13-23`（health 的 schema 就来自这里）

```ts
export function migrationStatus(): { version: number; design: string; lineage?: Record<string, string> } {
  const row = getDb().prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: number } | undefined;
  let lineage: Record<string, string> = {};
  try {
    const rows = getDb().prepare('SELECT key, value FROM db_lineage').all() as unknown as { key: string; value: string }[];
    lineage = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  } catch { lineage = {}; }
  return { version: row?.version ?? 0, design: DESIGN_VERSION, lineage };
}
```

`routes.ts:171-178` 的 `/api/health` = `{ ok, version, startedAt, uptimeMs, db, schema: migrationStatus() }`。

---

## §6 `scripts/accept-count.mjs:35-43`（只对总分）

```js
const TARGETS = [
  { file: 'docs/HANDOFF.md', why: '接手清单开头「N 套 / M 项全绿」' },
  { file: 'docs/KNOWN-ISSUES.md', why: '「验收计数是人肉改的」那一行引用' },
  { file: 'docs/reference/REMAINING.md', why: '一句话结论里的「N 套脚本 / M 项断言」' },
  { file: 'README.md', why: 'README 的验收段' },
];
const COUNT_RE = /(\d+)\s*套(?:脚本)?\s*\/\s*(\d+)\s*项(?:断言)?/g;
```

账本 `tmp/accept-count.json` 已经有 `details: [{name, pass, total}]`（83 条），只是**没人核**。

---

## §7 `apps/web/src/components/Markdown.tsx`（两处关键：没有 urlTransform、有 table 样式但没插件）

```tsx
<ReactMarkdown
  // ★ 不启用 rehype-raw：agent 的输出一律当纯 markdown 处理，HTML 标签原样显示
  components={{
    a: ({ href, children }) => {
      if (typeof href === 'string' && href.startsWith('podchat-file:')) { … return <FileChip … />; }   // ← 拿不到
      …
    },
    table: ({ children }) => (<div className={styles.tableWrap}><table className={styles.table}>{children}</table></div>),
  }}
>{wrapped}</ReactMarkdown>
```

没有 `remarkPlugins`，没有 `urlTransform` ⇒ `podchat-file:` 被默认 transform 清成 `''`，表格不解析。

## §8 `apps/web/src/lib/filepaths.ts:187-189`（chip 就是一条 `podchat-file:` 链接）

```ts
function chipLink(path: string, label?: string): string {
  return `[${label ?? path}](podchat-file:${encodeURIComponent(path)})`;
}
```

## §9 真渲染探针输出（react-markdown@9 + `renderToStaticMarkup`，`node tmp/probe-md.mjs`）

```
IN : "[裸路径](podchat-file:self%2Fa.md)"      OUT: <p><a href="">裸路径</a></p>
IN : "[相对](shared/a.md)"                     OUT: <p><a href="shared/a.md">相对</a></p>
IN : "[js](javascript:alert(1))"               OUT: <p><a href="">js</a></p>
IN : "| a | b |\n| --- | --- |\n| 1 | 2 |"     OUT: <p>| a | b | …（整块当文本）
IN : "~~删~~ 和 <b>html</b>"                   OUT: <p>~~删~~ 和 &lt;b&gt;html&lt;/b&gt;</p>
```

加 `urlTransform` 之后（`tmp/probe-md2.mjs`）：

```
OUT: <p><span class="chip">CHIP:self/a.md:裸路径</span></p>   ← 恢复了
OUT: <p><a href="">js</a></p>                                  ← javascript: 仍被清（对）
```

---

## §10 `apps/web/src/components/ToolCallCard.tsx:36-39`（brief 是 `<pre>`）

```tsx
{/* 人话摘要：后端 renderToolBrief 写的，一行里能看出「查了什么、查到几条」 */}
<pre className={styles.brief}>{it.brief}</pre>
{/* 原始返回：默认折叠，排查时才看 */}
<RawPayload value={it.result} />
```

## §11 `package.json` 依赖段（zod 在，remark-gfm / jsdom 不在）

```json
"dependencies": { "fastify": "^5.2.1", "pdfjs-dist": "6.5.438", "picomatch": "4.0.7", "ws": "^8.18.0", "zod": "^3.24.1" },
"devDependencies": { … "react-markdown": "^9.0.3", "shiki": "^1.29.1", … }
```

`grep -r "from 'zod'" apps scripts` = **0 命中**；`node_modules` 里两个 lockfile 都在（npm + pnpm）。

## §12 `apps/server/src/providers/types.ts:129-142`（retriable：有声明、有赋值、无读者）

```ts
export class ProviderError extends Error {
  code: string; status?: number; detail?: string;
  retriable: boolean;              // ← 0 处读
  maxTokensLimit?: number;
  constructor(code: string, message: string, opts: { status?: number; detail?: string; retriable?: boolean; maxTokensLimit?: number } = {}) { … }
}
```

赋值处：`openai.ts:139/147/166`、`ollama.ts:115`、`mock.ts:98/171`。`shouldAutoRetry` 全库无此符号。

## §13 `apps/server/src/core/repo.ts:163`（默认 max_tokens）

```ts
input.params_json ?? JSON.stringify({ temperature: 0.8, max_tokens: 1024 }),
```

## §14 `apps/server/src/core/repo.ts:1079-1091`（未读：不看 muted）

```ts
export function unreadByChat(memberId: string): { chatId: string; count: number }[] {
  const rows = getDb().prepare(`SELECT c.id AS chatId,
      (SELECT COUNT(*) FROM messages m
        WHERE m.chat_id = c.id AND m.deleted = 0 AND m.kind <> 'pass'
          AND m.seq > COALESCE((SELECT last_read_seq FROM cursors WHERE c.id = …), 0)
          AND (m.sender_id IS NULL OR m.sender_id <> ?)) AS count
    FROM chats c WHERE c.archived = 0`).all(memberId, memberId) as …;
  return rows.filter((r) => r.count > 0);
}
```

## §15 `scripts/accept-lineage.mjs:47-67`（已经在抓子进程输出，加 WARN 断言不用新基建）

```js
async function bootAndReadHealth(dataDir, port) {
  const child = spawn(process.execPath, [TSX, 'apps/server/src/main.ts'], { env: { …process.env, PORT, DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  const body = await waitFor(async () => { …GET /api/health… }, 30000);
  child.kill('SIGTERM');
  return { body, out };
}
```

## §16 `apps/web/src/lib/floatpos.ts:72-100`（现有夹边界：语义是「可拖动浮层」，不是菜单）

```ts
export function clampFloatRect(rect: FloatRect): { x: number; y: number } {
  // ① y >= 0（标题栏不许飞出屏幕上沿） ② y <= vh - FLOAT_HANDLE_MIN
  // ③ x >= -(w - 96)  ④ x <= vw - 40   ⑤ 比视口高 → y=0   ⑥ 比视口宽 → [vw-w, 0]
}
```

★ 菜单要的是「**整块**在视口内 + 右下翻转」，那套 96/40 的「留抓手」口径不适用。

## §17 `scripts/lib/suites.mjs`（清单字段）

```js
// name 汇总里显示的名字（含套件覆盖什么） / file 脚本路径 / tsx 用 tsx 跑 / serial 必须独占
export const SUITES = [ { name: '…', file: 'scripts/….mjs', tsx: false }, … ];   // 83 条
```
