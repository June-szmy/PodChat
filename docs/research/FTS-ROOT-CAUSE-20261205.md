# 文件 FTS 的 13.5× 异常：根因实测（v1.4 前置调查）

> 基线：v1.3.0 / schema v12 / 115 套 3944 项；`data\app.db` = **107.40 MB（另 43.10 MB WAL）**
> 用途：v1.4 要动这条之前的事实底稿。所有数字都是在本机活库的**副本**上实测的，没在活库上跑过任何写操作。
> by 知理 · 生成于 2026-12-05 02:40

## 0. 一句话

**不是 trigram 的固有膨胀，也不是 `rememberFile()` 漏 delete，是「同一批 chunk 被反复删了重插」留下的 FTS 旧块没回收。**

- 3984 个 chunk、3.85 MB 正文，索引本体却占了 **62.69 MB**
- 跑一次 `optimize` → **15.06 MB**；行数仍是 3984、检索结果与 `LIKE` 真值逐条相同、`integrity-check` 通过
- 但**文件大小一点没变**（107.41 MB），释放的页进了 freelist（**54.83 MB**）—— 必须再 `VACUUM`，文件才落到 **52.36 MB**

## 1. 现状数字（活库 snapshot，只读）

| 项 | 值 |
|---|---|
| `files` 行 / 其中活的行 | 1076 / 375 |
| `file_chunks` 行 | 3984 |
| `file_chunks` 正文合计 | 3,851,283 字符 |
| `file_text_fts` 行 | 3984 |
| `file_text_fts_data` | **62.69 MB / 16,046 页** |
| `file_text_fts_content` | 7.55 MB |
| `file_text_fts_idx` | 240 KB |
| 孤儿 FTS 行 / 孤儿 chunk / 已删文件的残留 chunk | 0 / 0 / 0 |

同库对照（同一个 trigram 分词器）：

| 表 | 行 | 正文字符 | `_data` | 每索引字符 |
|---|---|---|---|---|
| `file_text_fts` | 3984 | 3,851,283 | 62.69 MB | **17.07 B/字** |
| `messages_fts` | 1371 | 460,690 | 2.98 MB | **6.79 B/字** |

差 2.5 倍。剩下的差不是分词器给的，是下面这件事给的。

## 2. 根因：churn

`rememberFile()` 的写法是「更新元数据 → `dropChunks()` 删旧块 → `addChunks()` 插新块」，
`dropChunks()` **确实删了 FTS 行**（`DELETE FROM file_text_fts WHERE rowid=?`，一条不漏）。
问题在 FTS5 的删除语义：`DELETE` 只写 tombstone，**不立即回收已分配的块**。

这条库里 churn 有多大：

| 指标 | 值 |
|---|---|
| `file_chunks` 历史插过的行数（`MAX(id)-MIN(id)+1`） | **23,885** |
| 现存活 chunk | 3,984 |
| 历史写入 / 现存 | **6.0×** |
| `files` 世代数（同一路径被重建过几次） | 1076 代 / 649 条路径，最多 7 代 |
| 已删世代 | 701（`extra` 一个根就 681） |
| 重复正文的 chunk 组 | 416 |

**同一批内容被重建了 6 轮**，每轮 delete+insert，FTS 就多攒一层旧块 → 62.69 MB。

## 3. 三条回收路实测

都是拷一份 `app.db`（含 `-wal` / `-shm`）在副本上跑，跑完 `VACUUM` 再量。

| 路 | 文件大小 | `file_text_fts_data` | 耗时 |
|---|---|---|---|
| 原样 | 107.41 MB | 62.69 MB | — |
| 只 `VACUUM` | 100.17 MB | 62.70 MB | 1.3 s |
| `optimize`（不 VACUUM） | 107.41 MB | **15.06 MB** | 1.2 s |
| `optimize` + `VACUUM` | **52.36 MB** | **15.06 MB** | 1.2 s + 1.3 s |
| `rebuild` + `VACUUM` | 54.22 MB | 16.91 MB | 2.0 s |

- `optimize` 把索引本体砍掉 **76%**（62.69 → 15.06 MB），行数不变（3984）
- 不 `VACUUM` 时文件不变，因为页进了 freelist：**freelist 从 7.03 MB 涨到 54.83 MB**
- 连跑两次 `optimize`，第二次不动（15.06 → 15.06），说明第一次已经合干净
- `rebuild` 效果接近（16.91 MB），但慢 70%，且要重扫全部正文

### 3.1 那一版「optimize 涨了」其实是量错了口径

同一份副本、同一时刻，三个口径分别是：

| 时刻 | `app.db` | `-wal` | db+WAL |
|---|---|---|---|
| 拷过来原样 | 107.41 MB | 43.10 MB | 150.51 MB |
| `optimize` 后（没 checkpoint） | 107.41 MB | **59.26 MB** | **166.67 MB** |
| `optimize` 后 + `wal_checkpoint(TRUNCATE)` | 107.41 MB | 0 | 107.41 MB |
| 再 `VACUUM` | **52.36 MB** | 52.67 MB | 105.03 MB |

`optimize` 的改动先写进 WAL，WAL 当场涨 16.16 MB；此时量「db+WAL」就会看到「涨了」。
**索引本体（`file_text_fts_data`）在任何时刻都没有因为 optimize 变大过。**
v1.3.0 记的「80.36 → 82.31 MB（+1.95 MB）」与这里的 +16.16 MB 不是同一个量，但方向一致：
量到的是「库文件 + WAL」的合计，不是索引本体。



## 4. 安全性：回收之后搜索还对不对

在副本上取库里真实出现的 3 字片段，逐个比 `LIKE` 真值与 `MATCH` 命中：

| 片段 | `LIKE` 真值 | optimize 前 `MATCH` | optimize 后 `MATCH` |
|---|---|---|---|
| 用户侧 | 41 | 41 | 41 |
| 节号沿 | 14 | 14 | 14 |
| 审的取 | 5 | 5 | 5 |

- `integrity-check` 通过
- 三字以上走 trigram 命中正常；一二字本来就是走 `LIKE` 旁路（口径未变）

## 5. 要纠正的一条旧结论

v1.3.0 的 CHANGELOG 与 KNOWN-ISSUES 里写着「`optimize` 不但没回收，反而涨了 1.95 MB（80.36 → 82.31 MB）」。

本次在同一台机器、同一份库的副本上，`optimize` 让索引本体掉了 47.6 MB，文件本体前后都是 107.41 MB。
当时那个「涨 1.95 MB」量到的应该是 **db + WAL 的合计**（`optimize` 会把改动写进 WAL，WAL 当场涨），
不是索引本体膨胀。**索引本体从没有因为 optimize 变大过。**

这条要按「实测推翻」标在 KNOWN-ISSUES，不是删掉——下一个人看到前后矛盾会以为文档坏了。

## 6. 另一条旧结论：写入路径不漏 delete

`dropChunks()` 逐行 `DELETE FROM file_text_fts WHERE rowid=?`，`file_chunks` 与 FTS 行数**逐行相等**（3984 / 3984），
孤儿 FTS 行 0、孤儿 chunk 0。**「漏 delete」这个假设实测不成立。**

## 7. 这版没验过的

- 没在活库上跑过 `optimize` / `VACUUM`（活库 WAL 43 MB、服务在跑）
- 没测过「churn 降低之后隔多久会再涨回来」（需要几天的真实写入量）
- `optimize` + `VACUUM` 的耗时是在 107 MB 的库上测的；库涨到 500 MB 时没测
