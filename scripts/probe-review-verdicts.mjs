/**
 * 核评审提的那些「必炸雷」到底成不成立。
 * 只读，不碰源码。跑：node --experimental-strip-types scripts/probe-review-verdicts.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const S = (f) => readFileSync(join(here, '..', 'apps', 'server', 'src', 'core', f), 'utf8');

const strategy = S('strategy.ts');
const orch = S('orchestrator.ts');
const brakes = S('brakes.ts');
const turn = S('turn.ts');

const rows = [];
const ok = (name, pass, detail = '') => {
  rows.push({ name, pass });
  console.log(`${pass ? '成立' : '不成立'}  ${name}${detail ? '\n      ' + detail : ''}`);
};

// ── 雷 1：runSubRound 建占位没传 attemptIdx
const ph = orch.slice(orch.indexOf('先给所有 speaker 各挂一条 queued 占位'), orch.indexOf('setQueue(chat.id, queueItems)'));
ok(
  '雷1 占位建库没传 attemptIdx（默认 0，同一轮同一人会撞 UNIQUE）',
  ph.includes('appendMessage(') && !ph.includes('attemptIdx'),
  '占位块里确实没有 attemptIdx；schema 实测有 UNIQUE(chat_id, round_token, sender_id, attempt_idx)',
);

// ── 雷 1b：重试上限共用 attempt_idx
ok(
  '雷1b 手动重试的 3 次上限和 attempt_idx 绑在一起（cap≥3 会误伤）',
  /attemptIdx >= MAX_ATTEMPTS_PER_ROUND/.test(orch) && /MAX_ATTEMPTS_PER_ROUND = 3/.test(orch),
  'triggerUncaughtException 里 attemptIdx 就是那个唯一键的一部分，正常发言会推高它',
);

// ── 雷 2：加权随机把预排序洗掉
ok(
  '雷2 weightedSampleWithoutReplacement 对整个 pool 重排（预 sort 会被洗掉）',
  /keyed\.sort\(\(a, b\) => b\.key - a\.key\)/.test(strategy),
  '它按 u^(1/w) 排序后 slice(0,k)，调用前的顺序确实无效',
);

// ── 雷 3：TurnResult 没有 delivered
const tr = turn.slice(turn.indexOf('export interface TurnResult'), turn.indexOf('const activeTurns'));
ok(
  '雷3 TurnResult 没有 delivered/sentStickers/sentFiles 字段',
  !/delivered|sentStickers|sentFiles/.test(tr),
  `字段只有 ${tr.match(/\b(\w+)\??:/g)?.join(' ') ?? ''}`,
);

// ── 雷 4：接力子轮传的是原始 triggerText
ok(
  '雷4 接力子轮复用 ctx.triggerText（点名会跟着复读）',
  /text: ctx\.triggerText/.test(orch),
  'orchestrator 接力那段确实传的是最初那句',
);

// ── 雷 5：normalizeRules 没进清单
ok(
  '雷5 normalizeRules 里没有 pool_mode / max_speaks 的处理',
  !/pool_mode|max_speaks/.test(brakes.slice(0, brakes.indexOf('// ---------------------------------------------------------------- 轮次状态'))),
  '只 clamp 了 pool_size/pool_window/... ，两个新语义都没进去',
);

// ── 雷 6：spoken 同时被 shouldContinueRound 和 min_speakers 用
ok(
  '雷6 state.spoken 不只喂 pickSpeakers（续轮判定也读它）',
  /state\.spoken\.length === 0/.test(brakes),
  'Brakes:163 读 spoken.length；min_speakers 兜底也是拿 speakers 数组，语义会跟着变',
);

// ── 雷 7：spokeCount 是 Map，用下标取值永远是 undefined
ok(
  '雷7 RoundState.spokeCount 是 Map（施工单写的 spokeCount[a.id] 取不到）',
  /spokeCount: Map<string, number>/.test(brakes),
  'B1 那行必须改成 .get() 或先转 plain object',
);

// ── 雷 8：queued / aborted 占位是 kind:'text'，会污染 cooling
ok(
  '雷8 占位消息 kind 是 text（cooldown 按 kind 过滤挡不住）',
  ph.includes("kind: 'text'") && ph.includes("status: 'queued'"),
  'C.2 只按 kind 过滤不够，必须再加 status',
);

// ── 雷 9：aborted 占位写的正文
ok(
  '雷9 aborted 占位写了可见正文（下一轮 30 秒窗口会当成发言）',
  /本轮提前收束/.test(orch),
  '文字落在 body.text 上，cooling 只按 kind/时间过滤，会算一条',
);

// ── 雷 10：noteSpoke 还在抽完就记
ok(
  '雷10 noteSpoke 现在仍在这两处（抽完就记）',
  (orch.match(/noteSpoke\(/g) ?? []).length === 2,
  'orchestrator:286 首轮 + :591 子轮',
);

// ── 对照：applyPoolMode 真的零调用
ok(
  '对照 applyPoolMode 全库零调用（可删）',
  !/applyPoolMode\s*\(/.test(strategy + orch + turn),
  '只在 brakes.ts 定义',
);

// ── 对照：delivered 判据已存在（turn.ts:1306）
ok(
  '对照 delivered 判据已存在于 turn.ts（可直接复用）',
  /text \|\| sentStickers\.length > 0 \|\| sentFiles\.length > 0/.test(turn),
  'v0.14 那条判据，cooling 和 spokeCount 都该吃它',
);

const pass = rows.filter((r) => r.pass).length;
console.log(`\n${pass}/${rows.length} 条评审意见核实成立`);
process.exit(0);
