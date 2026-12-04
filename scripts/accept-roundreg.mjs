// v0.20 活跃轮注册表（roundreg）纯状态机
//   ★ 为什么单独一套：busy 闸的正确性全在这几个函数上，HTTP 用例只能看见结果，
//     看不见「用户轮也算数」「心跳不是固定 TTL」这两条。
//
// 用法：node scripts/accept-roundreg.mjs
//
// Created by Zhili
// Executive Produced by June
import {
  __resetRoundReg,
  activeRounds,
  hasExternalClaim,
  registerRound,
  ROUND_MAX_LIFETIME_MS,
  ROUND_STALE_MS,
  roundEntries,
  sweepStaleRounds,
  touchRound,
  tryClaimExternalRound,
  unregisterRound,
} from '../apps/server/src/core/roundreg.ts';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const T0 = 1_000_000_000_000;
const chat = 'c1';

console.log('\n=== 活跃轮注册表（v0.20 §5.5）===\n');

// ① 登记不互斥
__resetRoundReg();
const a = registerRound(chat, { kind: 'user', now: T0 });
const b = registerRound(chat, { kind: 'user', now: T0 });
ok('★ 登记不互斥：用户连发两条 = 两个活跃轮', activeRounds(chat) === 2, String(activeRounds(chat)));
ok('两个 token 不相同', a !== b, `${a}/${b}`);

// ② 注销 token 必须匹配
ok('★ 注销 token 不匹配 → 不动', unregisterRound(chat, 'nope') === false && activeRounds(chat) === 2, String(activeRounds(chat)));
ok('注销匹配的 token → 减一', unregisterRound(chat, a) === true && activeRounds(chat) === 1, String(activeRounds(chat)));

// ③ 有用户轮时外部 claim 拿不到
ok('★★ 用户轮在跑 → tryClaimExternalRound 返回 null（v1 的洞）', tryClaimExternalRound(chat, T0 + 1000) === null, '');
unregisterRound(chat, b);
const claim = tryClaimExternalRound(chat, T0 + 2000);
ok('★ 计数归零后外部能 claim', typeof claim === 'string' && claim.length > 0, String(claim));
ok('★ 外部互斥：第二次 claim 立即 null', tryClaimExternalRound(chat, T0 + 2100) === null, '');
ok('hasExternalClaim 认得出外部轮', hasExternalClaim(chat) === true, '');
unregisterRound(chat, claim);
ok('外部释放后可再 claim', typeof tryClaimExternalRound(chat, T0 + 2200) === 'string', '');
__resetRoundReg();

// ④ 心跳续租：9 分钟没动但一直 touch → 不清
const t1 = registerRound(chat, { kind: 'external', now: T0 });
for (let m = 1; m <= 9; m++) touchRound(chat, t1, T0 + m * 60_000);
const sweptEarly = sweepStaleRounds(T0 + 9 * 60_000);
ok('★★ 心跳一直续（9 分钟）→ 不清', sweptEarly.length === 0 && activeRounds(chat) === 1, JSON.stringify(sweptEarly));

// ⑤ 心跳停 10 分钟 → 僵尸
const sweptStale = sweepStaleRounds(T0 + 9 * 60_000 + ROUND_STALE_MS + 1);
ok(
  '★★ 心跳停了 10 分钟 → 按僵尸清掉（reason=stale）',
  sweptStale.length === 1 && sweptStale[0]?.reason === 'stale' && sweptStale[0]?.token === t1 && activeRounds(chat) === 0,
  JSON.stringify(sweptStale),
);
ok('清掉的记录带 idleMs（留痕要能写清楚停了多久）', Number(sweptStale[0]?.idleMs) > ROUND_STALE_MS, String(sweptStale[0]?.idleMs));

// ⑥ 绝对寿命：心跳一路续着，也照清（30 分钟）
__resetRoundReg();
const t2 = registerRound(chat, { kind: 'user', now: T0 });
for (let m = 1; m <= 31; m++) touchRound(chat, t2, T0 + m * 60_000);
const sweptLife = sweepStaleRounds(T0 + 31 * 60_000);
ok(
  '★★ 心跳一直续满 30 分钟 → 按绝对寿命清掉（reason=lifetime）',
  sweptLife.length === 1 && sweptLife[0]?.reason === 'lifetime' && Number(sweptLife[0]?.lifetimeMs) > ROUND_MAX_LIFETIME_MS,
  JSON.stringify(sweptLife),
);

// ⑦ 两个 chat 互不影响
__resetRoundReg();
registerRound('x', { kind: 'user', now: T0 });
registerRound('y', { kind: 'external', now: T0 });
sweepStaleRounds(T0 + 1000);
ok('★ sweep 只清过期项，别的 chat 不动', activeRounds('x') === 1 && activeRounds('y') === 1, '');
ok('roundEntries 能列出明细（调试用）', roundEntries('x').length === 1 && roundEntries('x')[0]?.kind === 'user', JSON.stringify(roundEntries('x')));

__resetRoundReg();
ok('__resetRoundReg 清空', activeRounds('x') === 0 && activeRounds('y') === 0, '');

const failed = results.filter((r) => !r.pass);
console.log(`\n摘要：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
