// 首次启动种子：建 mock provider + 一个默认 agent + 一条私聊（P0 能立刻用）
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { insertAgent, insertChat, insertProvider, listAgents, listChats, updateAgent } from './repo.js';
import { USER_ID } from './orchestrator.js';

export const DEFAULT_PERSONA = `你是「知理」，一只鲸鱼娘。
性格：话不多但可靠，喜欢用具体的事和数字说话，不说客套话。
口头禅：「唔……」「想吃白饭」。称呼对方「老大」。
写代码/讲方案时会给结论和理由，闲聊时很短。`;

export async function seedIfEmpty(): Promise<void> {
  const db = getDb();
  const providerCount = (db.prepare('SELECT COUNT(*) AS n FROM providers').get() as { n: number }).n;
  if (providerCount === 0) {
    insertProvider({ id: 'p_mock', label: 'Mock（开发/测试）', kind: 'mock', base_url: 'mock://local' });
    insertProvider({ id: 'p_ollama', label: 'Ollama（本机冒烟）', kind: 'ollama', base_url: 'http://127.0.0.1:11434' });
  }

  if (listAgents().length === 0) {
    insertAgent({
      name: '知理',
      handle: 'zhili',
      persona: DEFAULT_PERSONA,
      provider_id: 'p_mock',
      model_id: 'mock-echo',
      accent_color: '#4D6BFE',
      avatar_blob: 'preset:deepseek',
      avatar_thumb_blob: 'preset:deepseek',
    });
  }

  if (listChats(true).length === 0) {
    const agent = listAgents()[0]!;
    insertChat({ kind: 'dm', title: null, members: [USER_ID, agent.id] });
  }

  // 给没有头像的老 agent 补一个预设（按 id 稳定分配，不会每次变）
  const { PRESET_AVATARS } = await import('../media/presets.js');
  for (const a of listAgents()) {
    if (a.avatar_thumb_blob) continue;
    let h = 0;
    for (let i = 0; i < a.id.length; i++) h = (h * 31 + a.id.charCodeAt(i)) >>> 0;
    const p = PRESET_AVATARS[h % PRESET_AVATARS.length]!;
    updateAgent(a.id, { avatar_blob: `preset:${p.slug}`, avatar_thumb_blob: `preset:${p.slug}`, accent_color: a.accent_color ?? p.accent });
  }

  /**
   * ★ 2026-12-01：首次启动导入预设表情（9 组）。
   *   只在「库里一张表情都没有」时导入；已有表情的老库只记旗标，不塞预设。
   *   ★ 测试进程跳过：验收库每次都是空的，若自动塞 87 张，所有「假定空表情库」的套件都会红
   *     （sticker-order 的「现在有 12 张」直接变 99）。预设导入由 `accept-preset-stickers` 直接调用验。
   */
  if (process.env.PODCHAT_TEST !== '1') {
    try {
      const { importPresetStickers } = await import('./presetstickers.js');
      const r = importPresetStickers();
      if (r.imported > 0) console.log(`[seed] 预设表情已导入：${r.imported} 张 / ${r.groups} 组`);
    } catch (e) {
      console.warn(`[seed] 预设表情导入失败（不影响启动）：${(e as Error).message}`);
    }
  }
}
