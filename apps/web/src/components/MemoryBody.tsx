// 记忆正文（右侧栏级 1 的一个内容页，v0.21.9 从「记忆抽屉浮层」拆出来）
//
// ★ 拆的理由（DESIGN-v0.21.9 §3）：抽屉是「占满右半边 + 遮住聊天」的模态，
//   看记忆的时候没法接着聊天，看完还得关。现在它是侧栏里可以 `‹ 返回` 的一页。
//   **内容一行没改**，只是把外壳（遮罩 / 标题栏 / ✕ / Esc）交给 `SideRail` 统一管——
//   桌面右栏和窄屏 sheet 用的是同一份，不抄两遍。
//
// ★ v0.11：`user`（关于老大我知道什么）这块删了，职责并进「用户资料卡」——
//   资料卡是**他自己声明**的，core 块是**agent 观察**的，两套混在一起会分不清可信度。
//   观察到的那些现在走 L2 archival（下面那个页签里能看见、能删）。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { coreBlockStatus } from '../lib/corelimits.ts';
import { useStore } from '../lib/store.ts';
import type { CoreBlockItem } from '../lib/types.ts';
import styles from './MemoryBody.module.css';

interface MemoryItem {
  id: string;
  tier: string;
  block: string | null;
  text: string;
  tags: string[];
  importance: number;
  sourceKind: string | null;
  hits: number;
  createdAt: number;
  updatedAt: number;
}

interface Hit extends MemoryItem {
  via: string;
  score: number;
  recency: number;
  importanceN: number;
  relevance: number;
}

/**
 * ★ v0.11：`user`（关于老大我知道什么）这块删了，职责并进「用户资料卡」——
 *   资料卡是**他自己声明**的，core 块是**agent 观察**的，两套混在一起会分不清可信度。
 *   观察到的那些现在走 L2 archival（下面那个页签里能看见、能删）。
 */
const BLOCK_LABEL: Record<string, string> = {
  relation: 'relation（关系沉淀）',
  rules: 'rules（纠偏守则）',
};

export function MemoryBody({ agentId }: { agentId: string }) {
  /** ★ v1.7.3：外部 agent 的记忆由它自己在外面管，抽屉里要说明，别让人以为是丢了 */
  const isExternal = useStore((s) => s.agents.find((a) => a.id === agentId)?.kind === 'external');
  const [tab, setTab] = useState<'core' | 'l2' | 'test'>('core');
  const [blocks, setBlocks] = useState<CoreBlockItem[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  /**
   * ★ v0.15.2：已遗忘（软删）的条数。
   *   以前抽屉只显示「记得的」，而 agent 卡片/文档写的是**含软删的总行数**，
   *   于是「57 条」对「5 条」看着像丢了 52 条。两个数都对，是没人说明白。
   */
  const [forgotten, setForgotten] = useState(0);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [msg, setMsg] = useState('');
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);

  async function loadCore() {
    const r = await api.coreBlocks(agentId);
    setBlocks(r.blocks);
  }
  async function loadL2() {
    // ★ v0.15.2：直接按 archival 取 —— 抽屉本来就只列 L2，这样 forgotten 也只数 L2
    const r = await api.memories(agentId, 'archival');
    setMemories(r.memories.filter((m) => m.tier !== 'L3_core'));
    setForgotten(r.forgotten ?? 0);
  }

  useEffect(() => {
    void loadCore();
    void loadL2();
  }, [agentId]);

  /**
   * ★ v0.21.9：切 agent 时回到第一个页签、清掉编辑态与检索结果。
   *   常驻侧栏之后组件**不会卸载**（DESIGN §3.6），所以上一个 agent 的草稿/命中会串过来。
   */
  useEffect(() => {
    setTab('core');
    setEditing(null);
    setDraft('');
    setMsg('');
    setQ('');
    setHits([]);
  }, [agentId]);

  async function saveBlock(b: CoreBlockItem) {
    setMsg('');
    try {
      await api.writeCoreBlock(agentId, b.block, draft);
      setMsg(`已保存 ${b.block}（${draft.length}/${b.limit} 字）`);
      setEditing(null);
      await loadCore();
      await useStore.getState().refreshStore();
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function rollback(b: CoreBlockItem) {
    setMsg('');
    try {
      const r = await api.rollbackCoreBlock(agentId, b.block);
      setMsg(`已回滚 ${b.block} 到上一版`);
      void r;
      await loadCore();
    } catch (e) {
      setMsg(`回滚失败：${(e as Error).message}`);
    }
  }

  /**
   * 遗忘（软删）。
   * ★ v0.16.0：之前这里 `catch {}` 把错误吞了 —— 用户点「忘掉」看着像成功，其实没删。
   *   现在：错误的头修了（api.ts 只在有 body 时才带），这里也不再吞错。
   */
  async function forget(id: string) {
    try {
      await api.forgetMemory(id);
      await loadL2();
    } catch (e) {
      setMsg(`遗忘失败：${(e as Error).message}`);
    }
  }

  async function search() {
    if (!q.trim()) return;
    setMsg('');
    try {
      const r = await api.searchMemories(agentId, q.trim());
      setHits(r.hits as unknown as Hit[]);
    } catch (e) {
      setMsg(`检索失败：${(e as Error).message}`);
    }
  }

  return (
    <>
      {/*
        ★ v1.7.3：外部 agent 的记忆是**它自己在外面（DSH 侧）管的** —— PodChat 这边只有身份和钥匙，
          它没有 memory_* 工具，L2 不会由它写入、L3 也不由它维护。不写清这件事，
          用户打开抽屉看到一片空白会以为「记忆坏了」。
      */}
      {isExternal && (
        <p className={styles.note}>
          这是<strong>外部 agent</strong>：它跑在 PodChat 外面（DSH 侧），人设与长期记忆都由外部程序自己管。
          这里的 L2 / L3 不会由它写入 —— 空白是正常的，不是记忆丢了。
        </p>
      )}
      <div className={styles.tabs}>
        <button className={`${styles.tab} ${tab === 'core' ? styles.active : ''}`} onClick={() => setTab('core')}>
          L3 core
        </button>
        <button className={`${styles.tab} ${tab === 'l2' ? styles.active : ''}`} onClick={() => setTab('l2')}>
          L2 档案 ({memories.length})
        </button>
        <button className={`${styles.tab} ${tab === 'test' ? styles.active : ''}`} onClick={() => setTab('test')}>
          召回测试
        </button>
      </div>
      {msg && <div className={styles.msg}>{msg}</div>}

      <div className={styles.body}>
        {tab === 'core' && (
          <>
            {blocks.map((b) => {
              const status = coreBlockStatus(b.text.length, b.limit);
              const isDisabled = b.disabled || status.disabled;
              const isOver = b.overLimit || status.overLimit;
              const overBy = isOver ? Math.max(0, b.text.length - b.limit) : 0;
              return (
                <div key={b.block} className={styles.block}>
                  <div className={styles.blockHead}>
                    <span className={styles.blockName}>{BLOCK_LABEL[b.block] ?? b.block}</span>
                    <span className={isDisabled ? styles.ownerUser : styles.ownerAgent}>
                      {isDisabled ? '已禁用' : 'agent 可写'}
                    </span>
                  </div>
                  <div className={styles.blockMeta} style={isOver ? { color: 'var(--warn)' } : undefined}>
                    {isDisabled ? (
                      <>已禁用（保留存量，调回 &gt;0 恢复）{b.text.length > 0 ? ` · 存量 ${b.text.length} 字` : ''}</>
                    ) : (
                      <>
                        {b.text.length} / {b.limit} 字
                        {isOver && `（已超限 ${overBy} 字，下次保存需压缩至 ${b.limit} 字以内）`}
                        <div className={styles.limitBar}>
                          <div
                            style={{
                              width: `${Math.min(100, b.limit > 0 ? (b.text.length / b.limit) * 100 : 0)}%`,
                              ...(isOver ? { background: 'var(--warn)' } : {}),
                            }}
                          />
                        </div>
                      </>
                    )}
                  </div>
                  {!isDisabled && editing === b.block ? (
                    <>
                      <textarea className={styles.textarea} rows={5} value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
                      <div className={styles.row}>
                        <button className={styles.primary} onClick={() => void saveBlock(b)}>
                          保存
                        </button>
                        <button className={styles.small} onClick={() => setEditing(null)}>
                          取消
                        </button>
                        <span className={styles.counter} style={draft.length > b.limit ? { color: 'var(--warn)' } : undefined}>
                          {draft.length}/{b.limit}
                        </span>
                      </div>
                    </>
                  ) : (
                    <>
                      <p className={styles.blockText}>{b.text || '（空）'}</p>
                      {!isDisabled && (
                        <div className={styles.row}>
                          <button
                            className={styles.small}
                            onClick={() => {
                              setEditing(b.block);
                              setDraft(b.text);
                            }}
                          >
                            编辑
                          </button>
                          <button className={styles.small} onClick={() => void rollback(b)}>
                            回滚上一版
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
            <p className={styles.note}>
              每次编辑都留 diff，可一键回滚——这是记忆系统出问题时唯一的救命绳。
            </p>
          </>
        )}

        {tab === 'l2' && (
          <>
            {memories.length === 0 && <p className={styles.note}>还没有 L2 记忆。聊久了它会自己写（memory_insert），或者你也可以让它写。</p>}
            {/**
             * ★ v0.15.2：把「已遗忘」单独说一句。
             *   软删是留审计的（`superseded_by`），不是丢了；但不说明白，
             *   用户拿「总条数」减「这里的条数」会以为数据丢了。
             */}
            {forgotten > 0 && (
              <p className={styles.note}>
                另有 {forgotten} 条已遗忘（软删留审计，不参与检索；点「忘掉」不是硬删）
              </p>
            )}
            {memories.map((m) => (
              <div key={m.id} className={styles.memItem}>
                <div className={styles.memHead}>
                  <span className={m.sourceKind === 'inferred' ? styles.inferred : styles.said}>
                    {m.sourceKind === 'inferred' ? '推断' : m.sourceKind === 'imported' ? '导入' : '明说'}
                  </span>
                  <span className={styles.memTime}>{new Date(m.createdAt).toLocaleDateString()}</span>
                  <span className={styles.memHits}>命中 {m.hits}</span>
                  <button className={styles.tiny} onClick={() => void forget(m.id)}>
                    忘掉
                  </button>
                </div>
                <p className={styles.memText}>{m.text}</p>
                {m.tags.length > 0 && (
                  <div className={styles.tags}>
                    {m.tags.map((t) => (
                      <span key={t} className={styles.tag}>
                        {t}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </>
        )}

        {tab === 'test' && (
          <>
            <div className={styles.row}>
              <input
                className={styles.input}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void search()}
                placeholder="查一条记忆试试（2 字中文也走 LIKE 兜底）"
              />
              <button className={styles.primary} onClick={() => void search()}>
                检索
              </button>
            </div>
            {hits.map((h) => (
              <div key={h.id} className={styles.memItem}>
                <div className={styles.memHead}>
                  <span className={styles.via}>{h.via}</span>
                  <span className={styles.scoreLine}>
                    score {h.score} = rec {h.recency} + imp {h.importance} + rel {h.relevance}
                  </span>
                </div>
                <p className={styles.memText}>{h.text}</p>
              </div>
            ))}
            {hits.length === 0 && q && <p className={styles.note}>没命中。2 字查询走 LIKE 全表扫，≥3 字走 FTS5 trigram。</p>}
          </>
        )}
      </div>
    </>
  );
}
