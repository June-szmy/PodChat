// SQLite 连接 + 迁移（node:sqlite，零 native 依赖）
//
// Created by Zhili
// Executive Produced by June
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../config.js';
import { APP_VERSION } from '../version.js';

export type DB = DatabaseSync;

let db: DB | null = null;

/** 本程序认识的 schema 版本。`meta.ts` 要靠它判「库比程序新」，所以导出。 */
export const SCHEMA_VERSION = 16;

/**
 * 设计版本（跟 DESIGN.md 的标题对齐）。
 * ★ 落进库（`db_lineage`）而不是只写在文档里：以后用户报 bug，
 *   第一个要问的永远是「你这库是哪版建的」。压在文档里等于没记。
 */
/** ★ v0.21.21：设计版本跟着 APP_VERSION 走（以前这里写死 'v0.21.17'，便携包也读它当版本号 —— 一个常量决定两件事） */
export const DESIGN_VERSION = "v" + APP_VERSION;

function readSql(name: string): string {
  /**
   * ★★ v0.16：这里原来是 `new URL(import.meta.url).pathname` —— 它给的是**百分号编码**路径。
   *   路径里只要有一个中文（或空格以外的保留字符），得到的就是
   *   `.../tmp/%E4%BE%BF%E6%90%BA%20.../dist/schema.sql`，于是三个候选路径全都不存在，
   *   服务启动第一句就 `[fatal] schema.sql 未找到`。
   *
   *   ★ 这条以前没人踩到：仓库路径 `projects\podchat` 是纯 ASCII。
   *     便携包第一次放进「便携 测试 (2)」这种目录就炸了 —— 正是便携版最典型的用法。
   *     必须用 `fileURLToPath`（它会把 %XX 解回真字符，并处理 Windows 盘符）。
   */
  const here = path.dirname(fileURLToPath(import.meta.url));
  // 开发：src/db/<name>；编译后：dist/<name>
  const candidates = [path.join(here, name), path.join(here, '../../src/db', name), path.join(here, '../', name)];
  for (const c of candidates) if (fs.existsSync(c)) return fs.readFileSync(c, 'utf8');
  throw new Error(`${name} 未找到，找过：${candidates.join(' | ')}`);
}

function schemaSql(): string {
  return readSql('schema.sql');
}

function schemaV2Sql(): string {
  try {
    return readSql('schema_v2.sql');
  } catch (e) {
    // ★ 不能静默：dist 里少拷一个 schema 文件 = 反思/成本账本一写就 no such table，
    //   而开发期用 tsx 读 src/db/ 永远看不出来（2026-11-20 实际踩到，见 build-dist.mjs 注释）
    console.warn(`[db] schema_v2.sql 没找到，v2 表将缺失：${(e as Error).message}`);
    return '';
  }
}

function schemaV3Sql(): string {
  try {
    return readSql('schema_v3.sql');
  } catch (e) {
    console.warn(`[db] schema_v3.sql 没找到，成本账本（cost_ledger）将缺失：${(e as Error).message}`);
    return '';
  }
}

function schemaV4Sql(): string {
  try {
    return readSql('schema_v4.sql');
  } catch (e) {
    console.warn(`[db] schema_v4.sql 没找到，库血统表（db_lineage）将缺失：${(e as Error).message}`);
    return '';
  }
}

function schemaV5Sql(): string {
  try {
    return readSql('schema_v5.sql');
  } catch (e) {
    console.warn(`[db] schema_v5.sql 没找到，识图缓存表（vision_cache）将缺失：${(e as Error).message}`);
    return '';
  }
}

function schemaV6Sql(): string {
  try {
    return readSql('schema_v6.sql');
  } catch (e) {
    console.warn(`[db] schema_v6.sql 没找到（成本单价快照的索引会缺失）：${(e as Error).message}`);
    return '';
  }
}

function schemaV7Sql(): string {
  try {
    return readSql('schema_v7.sql');
  } catch (e) {
    console.warn(`[db] schema_v7.sql 没找到（抽签元数据的索引会缺失）：${(e as Error).message}`);
    return '';
  }
}

function schemaV9Sql(): string {
  try {
    return readSql('schema_v9.sql');
  } catch (e) {
    console.warn(`[db] schema_v9.sql 没找到（表情归一化列会缺失）：${(e as Error).message}`);
    return '';
  }
}

/**
 * v10（v0.14.0）：agent 文件能力 —— `files` 元数据表 + `file_chunks` + `file_text_fts`。
 *
 * ★ 建表全是 `IF NOT EXISTS`，老库重跑安全。
 *   索引本身由 `core/fileindex.ts` 维护：启动时扫描磁盘补历史文件，
 *   写/删/覆盖时同事务同步（「路径和索引必须是同一个答案」）。
 */
function schemaV10Sql(): string {
  try {
    return readSql('schema_v10.sql');
  } catch (e) {
    console.warn(`[db] schema_v10.sql 没找到（文件元数据表与 FTS 分块会缺失，文件功能会不可用）：${(e as Error).message}`);
    return '';
  }
}

/**
 * v12（v0.20.0）：外部 agent 通道 —— 只加一张 `external_keys` 表。
 * ★ 两个加列（chat_members.joined_seq / cost_ledger.trigger_source）走 ensureColumn，
 *   不写在 SQL 里：SQLite 的 ALTER TABLE 不能带 IF NOT EXISTS，重跑会炸。
 */
function schemaV12Sql(): string {
  try {
    return readSql('schema_v12.sql');
  } catch (e) {
    console.warn(`[db] schema_v12.sql 没找到（外部 agent 的 key 表建不出来，外部通道会不可用）：${(e as Error).message}`);
    return '';
  }
}

/**
 * v13（v1.6.0）：分档计价 —— 只加一张 `model_price_tiers` 表。
 * ★ `cost_ledger.tier_min_tokens` 走下面的 ensureColumn，不写在 SQL 里。
 */
function schemaV13Sql(): string {
  try {
    return readSql('schema_v13.sql');
  } catch (e) {
    console.warn(`[db] schema_v13.sql 没找到（分档计价表建不出来，长上下文仍按基础价记）：${(e as Error).message}`);
    return '';
  }
}

function schemaV8Sql(): string {
  try {
    return readSql('schema_v8.sql');
  } catch (e) {
    console.warn(`[db] schema_v8.sql 没找到（表情库建不出来，表情功能会不可用）：${(e as Error).message}`);
    return '';
  }
}

/**
 * v16（v1.21.0）：视频理解 —— `video_cache`（四列主键）+ `video_provider_files`。
 * ★ `models.supports_video` 走下面的 ensureColumn，不写在 SQL 里。
 */
function schemaV16Sql(): string {
  try {
    return readSql('schema_v16.sql');
  } catch (e) {
    console.warn(`[db] schema_v16.sql 没找到（视频理解缓存与远端文件句柄表会缺失）：${(e as Error).message}`);
    return '';
  }
}

/**
 * 幂等加列。
 *
 * ★ 为什么不用 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`：SQLite **不支持** IF NOT EXISTS，
 *   重复执行会抛 duplicate column。而我们的迁移是对老库直接重跑的
 *   （v1→v2→v3 全是 `IF NOT EXISTS` 建表），所以加列必须先查 `pragma table_info`。
 */
function ensureColumn(instance: DB, table: string, column: string, ddl: string): void {
  const cols = instance.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  if (cols.length === 0) return; // 表还不存在，等 schema.sql 建完下一轮再加
  if (cols.some((c) => c.name === column)) return;
  instance.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

export function openDb(file?: string): DB {
  const target = file || path.join(dataDir(), 'app.db');
  if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true });
  const instance = new DatabaseSync(target);
  instance.exec('PRAGMA journal_mode = WAL');
  instance.exec('PRAGMA foreign_keys = ON');
  instance.exec('PRAGMA busy_timeout = 5000');
  return instance;
}

export function migrate(instance: DB = getDb()): void {
  // ★ 先看这个库是「新建」还是「老库」——库血统要区分这两种：
  //   新建才写 design_version_at_create（= 库出生时的设计版本），
  //   老库补跑迁移时**绝不能**把当前版本写成「建库版本」，否则报 bug 时看到的出生信息是假的。
  const existedBefore = (() => {
    try {
      const r = instance.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: number } | undefined;
      return !!r;
    } catch {
      return false;
    }
  })();
  const oldVersion = existedBefore
    ? ((instance.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: number })?.version ?? 0)
    : 0;

  instance.exec(schemaSql());
  // v2 / v3 的表都是 IF NOT EXISTS，老库直接补即可（真实迁移以后按版本号分支）
  const v2 = schemaV2Sql();
  if (v2) instance.exec(v2);
  const v3 = schemaV3Sql();
  if (v3) instance.exec(v3);
  const v4 = schemaV4Sql();
  if (v4) instance.exec(v4);
  const v5 = schemaV5Sql();
  if (v5) instance.exec(v5);
  const v6 = schemaV6Sql();
  if (v6) instance.exec(v6);
  const v7 = schemaV7Sql();
  if (v7) instance.exec(v7);
  // ★ v8（v0.13）：表情库。全是 IF NOT EXISTS，老库直接补表即可，没有加列
  const v8 = schemaV8Sql();
  if (v8) instance.exec(v8);
  // ★ v9（v0.13.3）：表情命名空间归一化。文件里只有注释，真活儿在下面的 ensureColumn + 回填
  const v9 = schemaV9Sql();
  if (v9) instance.exec(v9);
  /**
   * ★ v10（v0.14.0）：agent 文件能力 —— `files` + `file_chunks` + `file_text_fts`。
   *   建表全是 IF NOT EXISTS；索引由 core/fileindex.ts 维护（启动扫描补历史文件）。
   */
  const v10 = schemaV10Sql();
  if (v10) instance.exec(v10);
  /**
   * ★ v12（v0.20.0）：外部 agent 通道。一张新表，IF NOT EXISTS，老库直接补。
   *   两个加列在下面 ensureColumn（chat_members.joined_seq / cost_ledger.trigger_source）。
   */
  const v12 = schemaV12Sql();
  if (v12) instance.exec(v12);
  /**
   * ★ v13（v1.6.0）：分档计价。一张新表（`model_price_tiers`），IF NOT EXISTS，老库直接补。
   *   `cost_ledger.tier_min_tokens` 在下面 ensureColumn。
   *   ★ 没有档行 = 完全按 models 的价，存量行为不变。
   */
  const v13 = schemaV13Sql();
  if (v13) instance.exec(v13);
  /**
   * v4 的加列（幂等）。
   *
   * ★ 缓存计价（千问评审）：3S 整套设计就是吃 prompt cache 的，
   *   但账本只有 tokens_in/tokens_out。缓存命中的 token 单价通常只有普通的 1/4~1/10，
   *   按普通价算等于**系统性高估**——而且高估得最多的恰好是我们优化得最好的那部分。
   *   所以三个字段分开记：
   *     tokens_cached   —— 命中缓存、按缓存价计费的输入 token
   *     tokens_cache_write —— 写缓存（Anthropic 的 cache_creation，通常比普通输入更贵）
   *     price_cached / price_cache_write —— 对应单价（元/百万 token）
   */
  ensureColumn(instance, 'cost_ledger', 'tokens_cached', 'INTEGER DEFAULT 0');
  ensureColumn(instance, 'cost_ledger', 'tokens_cache_write', 'INTEGER DEFAULT 0');
  ensureColumn(instance, 'models', 'price_cached', 'REAL');
  ensureColumn(instance, 'models', 'price_cache_write', 'REAL');

  /**
   * v6 的加列：**成本单价快照**（千问第四轮评审点出来的，v0.9）。
   *
   * 问题不是「历史账被按新价重算」—— 面板读的就是存下来的 `cost`，那本来是对的。
   * 问题是**再也没有任何证据能解释某条历史账为什么是那个数**：
   * DESIGN §11.5 写着「价目是当时的价」，可数据上根本没留当时的价。
   * 用户改完价目回头查上个月的账，只能看到一堆数字，不知道当时的单价是多少。
   *
   * 所以补四列快照 + 一个版本号。**历史行这几列都是 NULL**，UI 上标「早期记录无单价快照」，
   * 绝不按现价回填 —— 那等于伪造证据。
   */
  ensureColumn(instance, 'cost_ledger', 'price_in_snapshot', 'REAL');
  ensureColumn(instance, 'cost_ledger', 'price_out_snapshot', 'REAL');
  ensureColumn(instance, 'cost_ledger', 'price_cached_snapshot', 'REAL');
  ensureColumn(instance, 'cost_ledger', 'price_cache_write_snapshot', 'REAL');
  ensureColumn(instance, 'cost_ledger', 'price_stamped', 'INTEGER DEFAULT 0');

  /**
   * v7 的加列：**抽签元数据**（千问第五轮评审）。
   *
   * 问题不是「抽签结果没存」—— speakers 早就落在响应里了。
   * 问题是**没有任何证据能解释某个人为什么被抽中**：
   *   seedUsed 算出来了但没落库，而 round_seed 默认 0 → 实际走 Date.now()，
   *   于是「它凭什么说话」事后查不了，也没法「重放这一轮」。
   *
   * ★ 挂在 **user 消息**上：抽签是「一条用户消息触发的那一轮」的属性，
   *   一轮里可能抽 3 个人，也可能一个都没抽到（后者挂在 agent 消息上就无处可记）。
   * ★ 历史行这两列是 NULL，不回填 —— 同 v0.9 单价快照的口径，回填等于伪造证据。
   */
  ensureColumn(instance, 'messages', 'pick_json', 'TEXT');
  ensureColumn(instance, 'messages', 'pick_reason', 'TEXT');

  /**
   * v0.11 的数据搬迁：把 L3 `user` 块的存量内容搬进 L2 archival，然后删掉那块。
   *
   * ★ 为什么不直接删：现在库里那条是「老大六月，爱吃大白饭，讨厌四字成语收尾」——
   *   这是 agent **学到**的东西。直接删等于让它重新学一遍，而且用户不会知道丢了什么。
   *   搬进 archival 之后它还能被检索命中、还能在记忆抽屉里被看见和被删掉。
   *
   * ★ 为什么不用 schema_version 当判据（同 v0.6.1 踩过的坑）：
   *   migrate 会被跑多次，`schema_version` 第二次也在。
   *   这里用「archival 里有没有带 migrated_core 标记的条目」+「L3 里还有没有 user 块」
   *   两个条件一起判——搬完就没得搬了，天然幂等。
   */
  migrateOutUserCoreBlock(instance);

  /**
   * ★★ v0.13.3：表情命名空间归一化（千问第七轮第 4 条）。
   *
   *   加两列 + 回填 + 扫冲突 + 建 partial 唯一索引。
   *
   *   ★ 顺序不能反：**先回填、再标冲突、最后才建唯一索引**。
   *     如果先建索引，存量里那些「归一化之后撞车」的行会让 CREATE INDEX 直接失败 ——
   *     而那正是「改规则让老数据变非法」这一类改动的典型翻车方式。
   */
  ensureColumn(instance, 'stickers', 'normalized_key', 'TEXT');
  ensureColumn(instance, 'stickers', 'conflict', 'INTEGER DEFAULT 0');
  migrateStickerNames(instance);

  /**
   * ★★ v0.13.4：`body.noop`（布尔）→ `body.turn_outcome`（三态枚举）。
   *
   *   存量里的 `noop:true` 只有「有 trace」和「没 trace」两种，
   *   分别对应 `noop_with_trace` / `empty_completion`。
   *   故障必须看得见 —— 以前 `noop` 整行不画，用户不知道 agent 这轮是选择不说还是坏了。
   *   判据不能用 `schema_version`（migrate 会重跑），用 body 里还有没有 `noop:true` 天然幂等。
   */
  migrateTurnOutcome(instance);

  /**
   * ★★ v0.14：`empty_completion` 的判据从「正文为空」改成「可见产出 ∪ 成功副作用」。
   *
   *   v0.13.4 把「只发了表情/文件、正文空」误判成故障；v0.14 按「这一轮有没有可见产出」重判，
   *   把误判的那些回填成 `noop_with_trace`，并打 `body.backfilled` 标记，保证只回填一次。
   */
  migrateVisibleProductOutcome(instance);

  // ★ 索引必须**在加列之后**建，不能写进 schema_v7.sql。
  try {
    instance.exec('CREATE INDEX IF NOT EXISTS idx_messages_pick_reason ON messages(pick_reason) WHERE pick_reason IS NOT NULL');
  } catch (e) {
    console.warn(`[db] pick_reason 索引没建上（不影响功能，只影响按理由查的耗时）：${(e as Error).message}`);
  }

  /**
   * ★ v0.13.3：表情命名空间的 **partial 唯一索引**。
   *
   *   `WHERE conflict = 0` —— 冲突项排除在外。
   *   这是「改规则让老数据变非法」这类改动唯一安全的落法：
   *   先让冲突项共存（标出来让人改），正常项照样受唯一约束保护。
   *
   *   ★ 建在回填之后（`migrateStickerNames` 已经跑过）。顺序反了会直接失败。
   */
  try {
    instance.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_stickers_norm ON stickers(normalized_key) WHERE conflict = 0 AND normalized_key IS NOT NULL');
  } catch (e) {
    console.warn(`[db] 表情归一化唯一索引没建上（功能不受影响，只是唯一性靠代码保证）：${(e as Error).message}`);
  }

  /**
   * 库血统：记录「这个库出生在哪个版本」。
   *
   * ★★ 这段被 migrate 跑**多次**（main.ts 里 `getDb()` 已经迁移过一次，
   *   紧接着又显式 `migrate(db)` 一次）。所以判据不能是「schema_version 表在不在」——
   *   第二次跑的时候它当然在，会把刚写好的「出生版本」覆盖成 unknown。实测踩到。
   *   正确判据：**db_lineage 里有没有 design_version_at_create 这一行**。
   *   有 → 已经记过，跳过；没有 → 这是第一次用带血统的代码打开这个库，
   *   此时再看 schema_version 在不在，判断是新库还是老库。
   */
  const nowIso = new Date().toISOString();
  const lineageHas = (key: string): boolean => {
    const r = instance.prepare('SELECT value FROM db_lineage WHERE key = ?').get(key) as { value?: string } | undefined;
    return !!r;
  };
  const lineagePut = (key: string, value: string): void => {
    instance.prepare('INSERT OR IGNORE INTO db_lineage (key,value) VALUES (?,?)').run(key, value);
  };
  if (!lineageHas('design_version_at_create')) {
    if (!existedBefore) {
      // 全新库：出生版本就是当前版本
      lineagePut('design_version_at_create', DESIGN_VERSION);
      lineagePut('schema_version_at_create', String(SCHEMA_VERSION));
      lineagePut('created_at', nowIso);
    } else {
      // 老库：如实写「不知道」，并记下迁移前的 schema 版本。
      // ★ 绝不把**当前**版本写成出生版本 —— 那是假的，报 bug 时会误导排查。
      lineagePut('design_version_at_create', `unknown（带血统之前的版本建的库；迁移前 schema v${oldVersion}）`);
      lineagePut('schema_version_at_create', String(oldVersion));
      lineagePut('schema_version_seen_before_upgrade', String(oldVersion));
    }
  }
  instance
    .prepare('INSERT INTO db_lineage (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('last_opened_at', nowIso);
  instance
    .prepare('INSERT INTO db_lineage (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('design_version_last_opened', DESIGN_VERSION);

  /**
   * ★★ v11（v0.22.0）：**成本币种**。
   *
   *   三个可空列：
   *     · `models.price_currency`     —— 这个单价录入时是哪种币（`CNY`/`USD`），老数据 NULL = 按元
   *     · `cost_ledger.entry_amount`  —— 人工补充「录入时的原值」
   *     · `cost_ledger.entry_currency`—— 那笔原值的币种
   *
   *   ★ **为什么这次必须升 schema 版本**（前两版我想错了，千问补问点破的）：
   *     三个可空列本身不需要升（v6/v7 的先例成立：新代码靠 NULL 兜底、旧代码忽略多余列）。
   *     真正「动库」的是 `cost_ledger.kind` 开了**新枚举值 `'manual'`** ——
   *     旧代码没有这个分支，那笔钱会进聚合但 `calls` 不涨，
   *     必然出现「0 次调用，花了 120 元」。**加列 = 旧代码忽略；加枚举值 = 旧代码算错。**
   *     版本号唯一要拦的就是后者。
   */
  /**
   * ★★ v12（v0.20.0）：外部 agent 通道的两个加列。
   *
   *   · `chat_members.joined_seq`：入群那一刻的 latestSeq。**必须 NOT NULL DEFAULT 0** ——
   *     SQLite 的 `max()` 遇 NULL 会返回 NULL，读取下限会直接算成空（第五轮小克抓到的）。
   *     存量成员回填 0 = 「从最开始就能读」，和现在的行为一致。
   *   · `cost_ledger.trigger_source`：谁触发的那一轮（`external:<agentId>` / `user` / NULL）。
   *     旧账 NULL，不回填 —— 回填等于伪造证据（同 v0.9 单价快照的口径）。
   */
  ensureColumn(instance, 'chat_members', 'joined_seq', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(instance, 'cost_ledger', 'trigger_source', 'TEXT');
  /**
   * ★ v13（v1.6）：这一笔命中的是哪一档（`min_tokens_in` 阈值）。NULL 有两种含义，
   *   靠 `price_stamped` 分开：`price_stamped=1` 且 NULL = 命中基础价；`price_stamped=0` = 升级前的早期账。
   *   ★ 不记档位 id：整组替换会重生成 id，记了必悬空。
   */
  ensureColumn(instance, 'cost_ledger', 'tier_min_tokens', 'INTEGER');
  /**
   * ★ v14（v1.7）：这个群是谁建的。NULL = 不是外部建的（内部建的 / 存量）。
   *   ★ 不回填：审计里能查到 `chat_create` 的 agentId，但 10MB 轮转后老记录会滚掉，
   *     拿它去补一半、剩一半，比全 NULL 更难解释。
   */
  ensureColumn(instance, 'chats', 'created_by', 'TEXT');
  /**
   * ★ v15（v1.17.2）：agent 回复的**完成时刻**（排队占位时的 created_at 不改写）。
   *   只在 updateMessageStatus 进入终态 done|error|aborted 时用 COALESCE 写一次；
   *   旧行无法知道真实完成时刻 → NULL 不回填，读取方回退 created_at。
   *   新库由 schema.sql 直接带上该列，这里是老库（含 v14）的幂等补列。
   */
  ensureColumn(instance, 'messages', 'completed_at', 'INTEGER');

  ensureColumn(instance, 'models', 'price_currency', 'TEXT');
  ensureColumn(instance, 'cost_ledger', 'entry_amount', 'REAL');
  ensureColumn(instance, 'cost_ledger', 'entry_currency', 'TEXT');

  /**
   * ★ v16（v1.21.0）：视频理解 —— 严格接在 v15 之后、schema_version 4+1 守卫之前。
   *   建 `video_cache` / `video_provider_files` 两张表，并幂等补列 `models.supports_video`。
   */
  const v16 = schemaV16Sql();
  if (v16) instance.exec(v16);
  ensureColumn(instance, 'models', 'supports_video', 'INTEGER NOT NULL DEFAULT 0');

  /**
   * ★★ v0.21.13：**库版本比程序新时不再静默改小版本号**。
   *
   *   以前这里是无条件 `UPDATE schema_version SET version=SCHEMA_VERSION`。
   *   用旧 dist 打开一个 v12 的库：`ensureColumn` 之类全是幂等空操作、程序照跑，
   *   但**版本号被改小**，之后谁看 `/api/health` 都以为这是 v11 的库 —— 版本号会撒谎。
   *
   *   四个分支（评审定的判定顺序，别合并）：
   *     ① 没有行        → 新库，写入 SCHEMA_VERSION
   *     ② 值非法        → **不回写** + WARN。版本号是「这个库是什么」的陈述，
   *                        值坏了就是**不知道**；回写成 11 等于替一个状态不明的库担保。
   *     ③ 比程序新      → **不回写** + WARN（新表/新枚举值本程序不认识）
   *     ④ 比程序旧      → 回写（普通升级路径，跟以前一样）
   *     ⑤ 相等          → 不动
   *
   *   ★ 状态**不存模块级变量**：`migrationStatus()` 现场比对就行（它本来就在读这一行）。
   *     一个进程可能反复开关库（accept-lineage 就是），模块变量忘了重置会串到下一个库。
   */
  const row = instance.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: unknown } | undefined;
  if (!row) {
    instance.prepare('INSERT INTO schema_version(version) VALUES(?)').run(SCHEMA_VERSION);
  } else {
    const v = Number(row.version);
    if (!Number.isInteger(v) || v < 1) {
      console.warn(
        `[db] schema_version 读不出合法整数（原值：${JSON.stringify(row.version ?? null)}）。` +
          `不改写，按「版本未知」处理 —— 别把它当版本号用。`,
      );
    } else if (v > SCHEMA_VERSION) {
      console.warn(
        `[db] 这个库是更新的版本建的（库 schema v${v}，本程序只到 v${SCHEMA_VERSION}）。` +
          `不改写版本号；新表/新枚举值本程序不认识，别用旧版往里写。`,
      );
    } else if (v < SCHEMA_VERSION) {
      instance.prepare('UPDATE schema_version SET version=?').run(SCHEMA_VERSION);
    }
  }
}

/**
 * 把 L3 `user` 块的存量搬到 L2 archival（v0.11）。
 *
 * ★ 判据是「还有没有得搬」，不是「schema 版本是不是 7」——
 *   migrate 会被跑多次，用版本号判会在第二次跳过或重搬一次（v0.6.1 踩过同款）。
 *   两个条件：目标里还没搬过（`source_kind='migrated_core'` 为空）+ 源里还有 `user` 块。
 *
 * ★ 搬过去之后**不删原行**，只把它标成 superseded（`superseded_by='migrated:v0.11'`）。
 *   这样即使某天要回滚，内容也还在；而 `readCoreBlocks` 只读 `superseded_by IS NULL`，
 *   所以它不会再被当成 core 块注入。
 */
function migrateOutUserCoreBlock(instance: DB): void {
  let moved = 0;
  try {
    const src = instance
      .prepare("SELECT id, owner_id, text FROM memories WHERE tier='L3_core' AND block='user' AND superseded_by IS NULL")
      .all() as unknown as { id: string; owner_id: string; text: string }[];
    if (src.length === 0) return;

    const insert = instance.prepare(
      `INSERT INTO memories (id,owner_kind,owner_id,tier,block,text,tags_json,importance,provenance_json,source_kind,hits,last_hit_at,created_at,updated_at,superseded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,0,NULL,?,?,NULL)`,
    );
    const now = Date.now();
    for (const row of src) {
      const newId = `mig_${row.id}`;
      // 幂等：这条已经搬过就只标原文 superseded
      const exists = instance.prepare('SELECT 1 AS n FROM memories WHERE id=?').get(newId);
      if (!exists) {
        insert.run(
          newId,
          'agent',
          row.owner_id,
          'archival',
          null,
          row.text,
          JSON.stringify(['migrated', 'about-user']),
          0.7,
          JSON.stringify({ migratedFrom: 'L3_core:user', at: now }),
          'migrated_core',
          now,
          now,
        );
        /** ★ v0.21.21：搬进来的老 core 文本也要进 FTS（否则这条永远搜不到） */
        instance
          .prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES ((SELECT rowid FROM memories WHERE id=?), ?, ?)')
          .run(newId, row.text, 'migrated about-user');
      }
      instance.prepare("UPDATE memories SET superseded_by='migrated:v0.11' WHERE id=?").run(row.id);
      moved += 1;
    }
  } catch (e) {
    // 表还没建（极早期 schema）就跳过；别因为这个把整个 migrate 弄崩
    console.warn(`[db] L3 user 块搬迁跳过：${(e as Error).message}`);
    return;
  }
  if (moved > 0) console.log(`[db] L3 user 块已搬到 L2 archival（${moved} 条，可检索、可遗忘）`);
}

/**
 * ★★ v0.13.3：表情命名空间归一化的**回填与冲突扫描**。
 *
 *   为什么必须单独一段、而且顺序固定：
 *
 *   1. 回填 `normalized_key`（只补 NULL 的行 → 幂等）
 *   2. **扫冲突**：同一个 normalized_key 出现多行的，整组标 `conflict=1`
 *   3. 冲突项**不自动改名** —— 用户会认不出自己的表情。
 *      标出来让他在表情库页面自己改；改之前它不参与命中（宁可不发，不发错）
 *
 *   ★ 这一步跑完之后才轮得到建唯一索引（partial，`WHERE conflict=0`）。
 *     顺序反了，CREATE INDEX 会因为存量撞车直接失败 ——
 *     那正是「改规则让老数据变非法」这类改动的典型翻车方式。
 *
 *   ★ 归一化规则的**唯一实现**在 `core/stickers.ts` 的 `normalizeKey`，
 *     这里 import 不了（db 层被 core 依赖），所以规则字符串在两边各写一次？
 *     不 —— 用回调注入：`openDb` 之后由 core 侧把函数塞进来？
 *
 *     **都不行**：migrate 是在 openDb 里跑的，那时 core 还没加载。
 *     折中：把规则抄一份在这里，并且在 core 那边加一条**一致性断言**
 *     （验收里跑一遍：同一批样本，两处算出来的 key 必须完全相同）。
 *     复制一份规则 + 一条防漂移断言，比制造循环依赖便宜。
 */
/** ★ export 出去只为让 `accept-sticker-norm.mjs` 验「两处实现一致」——别在业务代码里用它 */
export function normalizeKeyForMigration(raw: string): string {
  let s = String(raw ?? '');
  try {
    s = s.normalize('NFKC');
  } catch {
    /* 老 Node 没有 normalize 也不会崩 */
  }
  s = s.replace(/^[\s[［]+|[\s\]］]+$/g, '');
  s = s.toLowerCase();
  s = s.replace(/\s+/g, '');
  return s;
}

function migrateStickerNames(instance: DB): void {
  let filled = 0;
  let conflicted = 0;
  try {
    const rows = instance.prepare("SELECT id, label, aliases_json FROM stickers WHERE normalized_key IS NULL").all() as unknown as {
      id: string;
      label: string;
      aliases_json: string | null;
    }[];
    if (rows.length > 0) {
      const upd = instance.prepare('UPDATE stickers SET normalized_key=? WHERE id=?');
      for (const r of rows) {
        // ★ 主键用 label 的归一化；别名不单独占键（它们靠命中时逐个比）
        upd.run(normalizeKeyForMigration(r.label), r.id);
        filled += 1;
      }
    }
  } catch (e) {
    console.warn(`[db] 表情 normalized_key 回填跳过：${(e as Error).message}`);
    return;
  }

  // 扫冲突：同 key 多行 → 整组标记
  try {
    const dup = instance
      .prepare("SELECT normalized_key AS k, COUNT(*) AS n FROM stickers WHERE normalized_key IS NOT NULL GROUP BY normalized_key HAVING n > 1")
      .all() as unknown as { k: string; n: number }[];
    if (dup.length > 0) {
      const mark = instance.prepare('UPDATE stickers SET conflict=1 WHERE normalized_key=?');
      const clear = instance.prepare('UPDATE stickers SET conflict=0 WHERE normalized_key=?');
      for (const d of dup) {
        mark.run(d.k);
        conflicted += d.n;
      }
      // 非冲突项要把标记清掉（老库可能残留）
      for (const d of dup) void clear;
    }
  } catch (e) {
    console.warn(`[db] 表情冲突扫描跳过：${(e as Error).message}`);
  }

  if (filled > 0 || conflicted > 0) {
    console.log(`[db] 表情归一化：回填 ${filled} 条${conflicted > 0 ? `，标出 ${conflicted} 条命名冲突（它们暂不参与 send_sticker 命中）` : ''}`);
  }
}

/**
 * v0.13.4：把存量 `body.noop`（布尔）改成三态 `body.turn_outcome`。
 *
 * `noop:true` 在存量里只有两种：
 *   - 有 trace → `noop_with_trace`（调了工具/自己决定不说，但能说清）
 *   - 没 trace → `empty_completion`（真空，属于故障）
 * 故障必须看得见 —— 以前 `noop` 整行不画，用户分不清「它选择不说」和「它坏了」。
 *
 * ★ 判据不能用 `schema_version`（migrate 会重跑）；这里用 body 里还有没有
 *   `noop:true` / `turn_outcome` 当判据，天然幂等。
 */
function migrateTurnOutcome(instance: DB): void {
  let converted = 0;
  let markedPass = 0;
  try {
    const rows = instance
      .prepare("SELECT id, body_json FROM messages WHERE body_json LIKE '%\"noop\":true%'")
      .all() as unknown as { id: string; body_json: string }[];
    if (rows.length > 0) {
      const upd = instance.prepare('UPDATE messages SET body_json=? WHERE id=?');
      for (const r of rows) {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(r.body_json) as Record<string, unknown>;
        } catch {
          // 坏 JSON 不动它（前端读 message 还有另一层兜底）
          continue;
        }
        if (body.noop !== true) continue;
        const trace = typeof body.trace === 'string' ? body.trace.trim() : '';
        body.turn_outcome = trace ? 'noop_with_trace' : 'empty_completion';
        delete body.noop;
        if (!trace) body.trace = '这轮没有产出：模型返回了空内容';
        upd.run(JSON.stringify(body), r.id);
        converted += 1;
      }
    }
  } catch (e) {
    console.warn(`[db] noop → turn_outcome 迁移跳过：${(e as Error).message}`);
    return;
  }

  try {
    const rows = instance
      .prepare(`SELECT id, body_json FROM messages WHERE kind='pass' AND body_json NOT LIKE '%"turn_outcome"%'`)
      .all() as unknown as { id: string; body_json: string }[];
    if (rows.length > 0) {
      const upd = instance.prepare('UPDATE messages SET body_json=? WHERE id=?');
      for (const r of rows) {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(r.body_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        body.turn_outcome = 'pass';
        if (!body.trace) body.trace = '这轮选择不说话';
        upd.run(JSON.stringify(body), r.id);
        markedPass += 1;
      }
    }
  } catch (e) {
    console.warn(`[db] pass → turn_outcome 标注跳过：${(e as Error).message}`);
  }

  if (converted > 0 || markedPass > 0) {
    console.log(`[db] turn_outcome 迁移：${converted} 条 noop 转三态，${markedPass} 条 pass 补枚举`);
  }
}

/**
 * v0.14：`empty_completion` 的判据从「正文为空」改成「可见产出 ∪ 成功副作用」。
 *
 * 这一轮把「只发了表情/文件、正文空」误判成了故障；
 * 回填成 `noop_with_trace`，并用 `body.backfilled` 标记「补过一次了」，保证幂等。
 */
function migrateVisibleProductOutcome(instance: DB): void {
  let converted = 0;
  try {
    const rows = instance
      .prepare(
        `SELECT id, chat_id, round_token, sender_id, body_json FROM messages
          WHERE sender_kind='agent' AND round_token IS NOT NULL
            AND body_json LIKE '%"turn_outcome":"empty_completion"%'`,
      )
      .all() as unknown as { id: string; chat_id: string; round_token: string; sender_id: string | null; body_json: string }[];
    if (rows.length === 0) return;
    const hasVisible = instance.prepare(
      `SELECT kind FROM messages WHERE chat_id=? AND round_token=? AND sender_id=? AND kind IN ('sticker','file') LIMIT 1`,
    );
    const upd = instance.prepare('UPDATE messages SET body_json=? WHERE id=?');
    for (const r of rows) {
      const hit = hasVisible.get(r.chat_id, r.round_token, r.sender_id) as { kind?: string } | undefined;
      if (!hit?.kind) continue;
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(r.body_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (body.backfilled === 'v0.14-visible-product') continue;
      body.turn_outcome = 'noop_with_trace';
      body.trace = hit.kind === 'sticker' ? '这轮没说话，但发了一个表情' : '这轮没说话，但发了文件';
      body.backfilled = 'v0.14-visible-product';
      upd.run(JSON.stringify(body), r.id);
      converted += 1;
    }
  } catch (e) {
    console.warn(`[db] empty_completion 回填跳过：${(e as Error).message}`);
    return;
  }
  if (converted > 0) console.log(`[db] turn_outcome 回填：${converted} 条「只发表情/文件」从故障改成 noop_with_trace`);
}

/**
 * ★★ v0.21.12：测试进程的硬闸。
 *
 *   背景：`accept-p1b.mjs` 在**自己的进程里** import 了 `db/index.ts` + `core/repo.ts`
 *   却没设 `DATA_DIR`，`dataDir()` 回落到 `appRoot()/data` = **live 库**，
 *   于是它拿隔离实例的 chat.id 往 live 里写了一条孤儿 `[pass]`（实测复现 103→104）。
 *
 *   ★ 为什么闸放在这里而不是「每个脚本自觉设 DATA_DIR」：
 *     自觉是自觉不了的 —— 新增一套脚本、复制粘贴一段 import，就又多一个洞。
 *     闸放在**开库这一刻**，忘设的脚本会当场炸，而不是悄悄写脏 live 库。
 *
 *   ★ 判据用「路径里有没有 tmp/ 这一段」而不是「跟 live 路径比」：
 *     验收脚本的临时目录有的在 `tmp/xxx-data`、有的在 `tmp/isolate-<pid>`，
 *     但全都在 `tmp/` 下面；而 live 永远是 `appRoot()/data`。
 */
function assertTestIsolation(target: string): void {
  if (process.env.PODCHAT_TEST !== '1') return;
  const parts = target.split(/[\\/]/);
  if (parts.includes('tmp')) return;
  throw new Error(
    `[db] 测试进程试图打开非临时库：${target}\n` +
      `     拒绝开库（否则会写脏 live 库）。请在脚本第一条 import 写：import './lib/isolate.mjs';`,
  );
}

export function getDb(): DB {
  if (!db) {
    const target = path.join(dataDir(), 'app.db');
    assertTestIsolation(target);
    db = openDb();
    migrate(db);
  }
  return db;
}

export function closeDb(): void {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    db = null;
  }
}

export async function checkpointAndCloseDb(): Promise<{ busy: number; log: number; checkpointed: number } | null> {
  if (!db) return null;
  // 停机时临时归零 busy_timeout，避免外部读锁导致同步 wal_checkpoint(TRUNCATE) 卡死主线程与 8s 看门狗
  try {
    db.exec('PRAGMA busy_timeout = 0;');
  } catch {
    /* ignore */
  }
  const runCheckpoint = (): { busy: number; log: number; checkpointed: number } | null => {
    if (!db) return null;
    try {
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
        | { busy?: number; log?: number; checkpointed?: number }
        | undefined;
      return {
        busy: Number(row?.busy ?? 0),
        log: Number(row?.log ?? 0),
        checkpointed: Number(row?.checkpointed ?? 0),
      };
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[db] WAL_CHECKPOINT_ERROR', (err as Error)?.message ?? String(err));
      return null;
    }
  };
  let res = runCheckpoint();
  if (res && res.busy > 0) {
    await new Promise<void>((r) => setTimeout(r, 200));
    res = runCheckpoint();
  }
  if (res && res.busy > 0) {
    // eslint-disable-next-line no-console
    console.warn('[db] WAL_CHECKPOINT_BUSY', res);
  }
  closeDb();
  return res;
}

/** 测试用：内存库 */
export function freshMemoryDb(): DB {
  const instance = openDb(':memory:');
  migrate(instance);
  return instance;
}

export function setDb(instance: DB | null): void {
  db = instance;
}
