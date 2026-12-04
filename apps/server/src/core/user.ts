// 用户资料卡（v0.11）：你是谁 —— 名字 / 头像 / 一段自我介绍
//
// ★ 为什么单开一个模块而不是塞进 repo.ts：
//   它要同时被「HTTP 路由」「上下文装配」「导出」「摘要」「反思」四处读，
//   而 repo.ts 已经 890 行了。更重要的是：**这里要定义一份「默认值」和「校验」**，
//   散在调用方的话，「名字到底能不能为空」这种事会各写各的。
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';

const KEY = 'user.profile';

/**
 * ★ 默认名字是「用户」不是「六月」。
 *
 *   以前 `USER_NAME = '六月'` 是个常量硬编码在 orchestrator.ts 里，
 *   发给别人用第一天就得改代码。而且改的时候只改常量是**不够**的 ——
 *   导出 md、摘要 prompt、反思 prompt、引用块、气泡署名全都有各自的「六月」。
 */
export const DEFAULT_USER_NAME = '用户';

export interface UserProfile {
  /** 显示名。**不是主键** —— 主键永远是 `user:june`，见 orchestrator 的 USER_ID */
  name: string;
  /** 头像 blob（走 /api/blobs 那套内容寻址；null = 用首字生成） */
  avatarBlob: string | null;
  avatarThumbBlob: string | null;
  /** 一段自由文本。会整段进静态段，跟 agent 说「我是谁」 */
  bio: string;
}

export const DEFAULT_PROFILE: UserProfile = {
  name: DEFAULT_USER_NAME,
  avatarBlob: null,
  avatarThumbBlob: null,
  bio: '',
};

/** bio 的字节上限。600 字节 ≈ 200 个汉字，够写「我是谁、在哪、别用敬语」 */
export const BIO_MAX_BYTES = 600;
/** 名字的字节上限。20 字节 ≈ 6 个汉字。★ 判法跟表情标签一样用 UTF-8 字节，但**上限各自定**（表情 2026-11-28 提到 40，用户名没动） */
export const NAME_MAX_BYTES = 20;

export function readUserProfile(): UserProfile {
  const row = getSetting(KEY);
  if (!row?.plain) return { ...DEFAULT_PROFILE };
  try {
    const parsed = JSON.parse(row.plain) as Partial<UserProfile>;
    return {
      name: sanitizeName(parsed.name) || DEFAULT_USER_NAME,
      avatarBlob: parsed.avatarBlob ?? null,
      avatarThumbBlob: parsed.avatarThumbBlob ?? null,
      bio: typeof parsed.bio === 'string' ? parsed.bio.slice(0, BIO_MAX_BYTES) : '',
    };
  } catch {
    return { ...DEFAULT_PROFILE };
  }
}

export function writeUserProfile(patch: Partial<UserProfile>): { ok: boolean; error?: string; profile: UserProfile } {
  const cur = readUserProfile();
  /**
   * ★★ 2026-11-22 修的真 bug：「设置 → 我」传完头像、点保存，头像又没了。
   *
   *   原因不是前端：PUT `/api/user-profile` 只带 `{name,bio}`，但路由把
   *   `avatarBlob: b.avatarBlob`（undefined）也一起传进来；`{...cur, ...patch}`
   *   用 undefined **覆盖**了 cur 里的头像 → clean 里 `?? null` 把它写成 null。
   *
   *   口径：**undefined = 这次没动这个字段，null = 明确清空**。
   *   （「移除头像」走的就是 null，不能被这条修掉。）
   */
  const cleanPatch: Partial<UserProfile> = {};
  for (const k of Object.keys(patch) as (keyof UserProfile)[]) {
    if (patch[k] !== undefined) cleanPatch[k] = patch[k] as never;
  }
  const next: UserProfile = { ...cur, ...cleanPatch };

  // ★ 用字节判不用字符：中文一字 3 字节，`s.length` 会放过三倍长的名字
  if (Buffer.byteLength(next.name ?? '', 'utf8') > NAME_MAX_BYTES) {
    return { ok: false, error: `名字超过 ${NAME_MAX_BYTES} 字节（约 6 个汉字）`, profile: cur };
  }
  if (Buffer.byteLength(next.bio ?? '', 'utf8') > BIO_MAX_BYTES) {
    return { ok: false, error: `自我介绍超过 ${BIO_MAX_BYTES} 字节（约 200 个汉字）`, profile: cur };
  }
  const clean: UserProfile = {
    name: sanitizeName(next.name) || DEFAULT_USER_NAME,
    avatarBlob: next.avatarBlob ?? null,
    avatarThumbBlob: next.avatarThumbBlob ?? null,
    bio: (next.bio ?? '').trim(),
  };
  setSetting(KEY, { plain: JSON.stringify(clean) });
  return { ok: true, profile: clean };
}

/** 名字里的换行/多余空格会毁掉显示（也毁掉 prompt 里那一行） */
function sanitizeName(raw: string | undefined | null): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 40);
}

/**
 * 一次拿全 —— 给「导出 / 摘要 / 反思」这些散在各处的调用方用。
 *
 * ★ 为什么不各自 `readUserProfile().name`：
 *   那样每处都要 `import` 这个模块，而这四个模块本来跟用户档案没关系。
 *   给一个只回名字的函数，调用点改起来才是一行。
 */
export function userName(): string {
  return readUserProfile().name;
}
