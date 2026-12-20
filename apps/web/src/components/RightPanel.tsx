// 右栏：群成员 / 私聊成员 + 档案卡浮层 + 记忆抽屉入口（DESIGN §10.1）
//
// ★ v0.14.2：档案卡从「行内展开」改成「居中浮层」。
//   原因很直接：右栏 240px，卡片正文可用宽度不到 180px，人设一长就看不完。
//   现在点成员 = 开一张 520px 的卡，右栏只负责「名单」。
//
// ★ 同一个组件也被手机端的成员抽屉复用（`RightPanel` 只是外面包了一层 aside）——
//   不收进抽屉的话，手机上没有右栏就等于看不到成员。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useRef, useState } from 'react';
import { Avatar } from './Avatar.tsx';
import { SideRail } from './SideRail.tsx';
import { useStore } from '../lib/store.ts';
import { useFloatDrag } from '../lib/useFloatDrag.ts';
import { api } from '../lib/api.ts';
import type { Agent, Chat } from '../lib/types.ts';
import styles from './RightPanel.module.css';

function formatLastSeen(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? time : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

function presenceTitle(agent: Agent): string {
  const status = agent.online ? '在线' : '离线';
  if (typeof agent.last_seen_at === 'number' && Number.isFinite(agent.last_seen_at)) {
    return `${status} · 最后活跃 ${formatLastSeen(agent.last_seen_at)}`;
  }
  return agent.online ? '在线' : '离线 · 尚未活跃';
}

/** 纯展示层：给桌面右栏和手机抽屉共用 */
export function MemberPanel({ chat, agents, onClose }: { chat: Chat; agents: Agent[]; onClose?: () => void }) {
  const typing = useStore((s) => s.typing);
  const prefs = useStore((s) => s.prefs);
  const openRail = useStore((s) => s.openRail);
  const backToNav = useStore((s) => s.backToNav);
  /** 当前浮层里是谁；null = 没开 */
  const [cardId, setCardId] = useState<string | null>(null);

  const members = chat.members.map((id) => agents.find((a) => a.id === id)).filter((a): a is Agent => !!a);
  const cardAgent = cardId ? (agents.find((a) => a.id === cardId) ?? null) : null;

  /**
   * 切会话时把卡片关掉。
   * ★ DM + 偏好「私聊自动弹卡」开着时，自动弹第一个成员的卡 —— 这就是「自选」那一项。
   * ★ v0.21.9：记忆不再是自己管理的抽屉，进侧栏级 1，所以这里只剩卡片一份状态。
   */
  useEffect(() => {
    if (chat.kind === 'dm' && prefs.dmAutoCard) {
      const first = chat.members.find((id) => agents.some((a) => a.id === id)) ?? null;
      setCardId(first);
    } else {
      setCardId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id, prefs.dmAutoCard]);

  return (
    <>
      <div className={styles.header}>
        {chat.kind === 'group' ? `群成员 ${members.length}` : '成员'}
        {onClose && (
          <button className={styles.closeButton} onClick={onClose} title="关闭">
            ✕
          </button>
        )}
      </div>
      <div className={styles.list}>
        {members.map((a) => (
          <button
            key={a.id}
            className={styles.member}
            onClick={() => {
              setCardId(a.id);
              // ★ 开卡片 = 退回级 0（不关整个侧栏），见 DESIGN §3.5 互斥表
              backToNav();
            }}
            title={`看 ${a.name} 的档案`}
          >
            <Avatar agent={a} size={40} />
            <div className={styles.info}>
              <div className={styles.nameLine}>
                <span className={styles.name}>{a.name}</span>
                {typing[a.id] ? (
                  <span className={styles.typingDot} />
                ) : a.kind === 'external' ? (
                  <span
                    className={a.online ? styles.onlineDot : styles.offlineDot}
                    title={presenceTitle(a)}
                    aria-label={presenceTitle(a)}
                  />
                ) : null}
              </div>
              <div className={styles.sub}>
                @{a.handle}
                {a.model_id ? ` · ${a.model_id}` : ''}
              </div>
            </div>
            <span className={styles.chev}>›</span>
          </button>
        ))}
      </div>

      {cardAgent && (
        <AgentCardFloat
          agent={cardAgent}
          onClose={() => setCardId(null)}
          onOpenDrawer={() => {
            /**
             * ★ v0.21.9：记忆抽屉 → 侧栏级 1。
             *   两件事一起做：开内容 + **确保侧栏是展开的**。
             *   只关卡片不开侧栏的话，窄屏（sheet 关着）点完就什么都不剩了。
             */
            setCardId(null);
            openRail({ kind: 'memory', agentId: cardAgent.id });
          }}
        />
      )}
    </>
  );
}

/** 一张 agent 档案卡（居中浮层，v0.14.2 · v0.21.9 改非模态可拖动） */
function AgentCardFloat({ agent, onClose, onOpenDrawer }: { agent: Agent; onClose: () => void; onOpenDrawer: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  /**
   * ★ v0.21.9：卡片改成**非模态 + 可拖动**（DESIGN-v0.21.9 §2）。
   *   遮罩去掉、`pointer-events: none` 让下层聊天整块可点可滚，
   *   ✕ 和 Esc 仍然能关（点空白处关那条没了，所以底部提示也改了）。
   */
  const cardRef = useRef<HTMLDivElement | null>(null);
  const drag = useFloatDrag(cardRef);

  // Esc 关浮层（键盘用户的顺手操作）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  /**
   * 在资源管理器里打开它的工作区。
   * ★ 只有跑服务那台电脑能开；局域网手机点会收到 403，这里把原因原样显示。
   */
  async function openWorkspace() {
    setBusy(true);
    setMsg('');
    try {
      await api.openAgentWorkspace(agent.id);
      setMsg('已在资源管理器中打开');
    } catch (e) {
      setMsg(`打不开：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    /* ★ 非模态层：透明 + pointer-events:none，下层聊天整块可用 */
    <div className={styles.cardLayer}>
      {/* 外层 wrapper 承担 translate；内层 .cardFloat 保留入场动画 rise */}
      <div className={styles.cardDragWrap} style={{ transform: drag.offsetTransform }}>
        <div ref={cardRef} className={styles.cardFloat} role="dialog" aria-label={`${agent.name} 的档案`}>
          <div className={styles.cardHead} onMouseDown={drag.onHandleMouseDown} onDoubleClick={drag.reset} title="拖动可移动">
            <Avatar agent={agent} size={56} />
            <div className={styles.cardWho}>
              <div className={styles.cardName}>{agent.name}</div>
              <div className={styles.cardHandle}>
                @{agent.handle}
                {agent.model_id ? ` · ${agent.model_id}` : ''}
              </div>
            </div>
            <button
              className={styles.closeButton}
              onClick={onClose}
              onMouseDown={(e) => e.stopPropagation()}
              title="关闭"
            >
              ✕
            </button>
          </div>

        {/* ★ v1.7.3：外部 agent 的人设/记忆/模型都在外面（DSH 侧），这里只有身份和钥匙 ——
            以前这里显示「人设（空）」，用户会以为能在这里补人设。 */}
        {agent.kind === 'external' ? (
          <p className={styles.note}>
            这是<strong>外部 agent</strong>：它跑在 PodChat 外面（DSH 侧），人设、长期记忆、模型都由外部程序管理。
            这边只有它的身份和钥匙，改人设得去外部那边改。
          </p>
        ) : (
          <div className={styles.field}>
            <span className={styles.label}>人设</span>
            <p className={styles.persona}>{agent.persona || '（空）'}</p>
          </div>
        )}

        <div className={styles.metaRow}>
          <div className={styles.field}>
            <span className={styles.label}>模型</span>
            <span className={styles.value}>{agent.model_id ?? '未配置'}</span>
          </div>
          <div className={styles.field}>
            <span className={styles.label}>温度</span>
            <span className={styles.value}>{agent.params?.temperature ?? '-'}</span>
          </div>
        </div>

        <div className={styles.cardActions}>
          <button className={styles.drawerButton} onClick={onOpenDrawer}>
            记忆抽屉
          </button>
          <button className={styles.drawerButton} onClick={() => void openWorkspace()} disabled={busy} title="在跑服务那台电脑的资源管理器里打开 self/">
            {busy ? '打开中…' : '打开工作区'}
          </button>
        </div>
        {msg && <p className={styles.note}>{msg}</p>}
        {/* ★ 非模态之后「点空白处关闭」没了，提示要改口 */}
        <p className={styles.cardHint}>拖标题栏可移动 · 双击归位 · Esc 关闭</p>
        </div>
      </div>
    </div>
  );
}

export function RightPanel({ visible = true }: { visible?: boolean }) {
  /**
   * ★ v0.21.9：右栏本体只剩「宿主」这一件事 —— 层级、返回、✕、Esc 全在 `SideRail`。
   *   以前这里自己管「成员 / 文件」两个页签，和记忆抽屉、预览浮层各说各话，
   *   三套开关状态谁也不服谁。
   */
  return (
    <aside className={styles.panel}>
      <SideRail visible={visible} />
    </aside>
  );
}
