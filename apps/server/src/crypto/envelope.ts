// 信封加密：口令 → KEK(scrypt) → 每条 secret 独立 DEK(AES-256-GCM)
// 两种解锁模式：口令模式（默认，KEK 只在内存）/ 自动模式（master.key 放 configHome，不在 data/）
//
// Created by Zhili
// Executive Produced by June
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configHome } from '../config.js';

const SCRYPT_OPTS = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;
const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;

export type UnlockMode = 'passphrase' | 'auto';

export interface CipherBlob {
  iv: Buffer;
  tag: Buffer;
  data: Buffer;
}

export function randomBytes(n: number): Buffer {
  return crypto.randomBytes(n);
}

/**
 * 口令 → KEK。★ maxmem 必传，否则 ERR_CRYPTO_INVALID_SCRYPT_PARAMS
 *
 * ★★ v1.9.1：改成**异步**（`crypto.scrypt` 走线程池）。同步 scrypt 派生（N=2^17, r=8）峰值约 128MB，
 *   同步跑会把整个事件循环堵住数百毫秒 —— 解锁、改口令（两次派生）、首次设口令都会卡住全站。
 *   参数与 key 长度不变，只是不再阻塞；并发由 vault 的单飞闸统一排队。
 */
export function deriveKek(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, KEY_LEN, { ...SCRYPT_OPTS }, (err, dk) => {
      if (err) reject(err);
      else resolve(dk);
    });
  });
}

export function newSalt(): Buffer {
  return crypto.randomBytes(16);
}

export function sha256(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** AES-256-GCM 加密，AAD 绑记录身份（防密文换位） */
export function seal(key: Buffer, plaintext: Buffer | string, aad: string): CipherBlob {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([cipher.update(Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8')), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), data };
}

export function open(key: Buffer, blob: CipherBlob, aad: string): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(blob.tag);
  return Buffer.concat([decipher.update(blob.data), decipher.final()]);
}

/** 紧凑序列化：iv(12) | tag(16) | data */
export function pack(blob: CipherBlob): Buffer {
  return Buffer.concat([blob.iv, blob.tag, blob.data]);
}

export function unpack(buf: Buffer | Uint8Array): CipherBlob {
  const b = Buffer.from(buf);
  return { iv: b.subarray(0, IV_LEN), tag: b.subarray(IV_LEN, IV_LEN + TAG_LEN), data: b.subarray(IV_LEN + TAG_LEN) };
}

export function masterKeyPath(): string {
  return path.join(configHome(), 'master.key');
}

/** 自动模式：master key 落在 configHome（★ 故意不在 data/ 里） */
export function loadOrCreateMasterKey(): Buffer {
  const p = masterKeyPath();
  if (fs.existsSync(p)) {
    const raw = fs.readFileSync(p);
    if (raw.length >= KEY_LEN) return raw.subarray(0, KEY_LEN);
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const key = crypto.randomBytes(KEY_LEN);
  fs.writeFileSync(p, key, { mode: 0o600 });
  try {
    fs.chmodSync(p, 0o600);
  } catch {
    /* Windows 上 chmod 语义有限，忽略 */
  }
  return key;
}

/** 打码：sk-****abcd（日志与 UI 一律用这个） */
export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  const s = String(secret);
  if (s.length <= 8) return '****';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

/** 内存中的 KEK 持有者（绝不落盘） */
class Keyring {
  private kek: Buffer | null = null;
  private mode: UnlockMode = 'passphrase';
  private lastActivity = 0;

  get locked(): boolean {
    return this.kek === null;
  }

  get unlockMode(): UnlockMode {
    return this.mode;
  }

  setMode(mode: UnlockMode): void {
    this.mode = mode;
  }

  setKek(kek: Buffer): void {
    /** ★ v1.8.1（F6）：覆盖前把旧 KEK 擦掉，别让上一把 KEK 留在堆里 */
    this.kek?.fill(0);
    this.kek = Buffer.from(kek);
    this.touch();
  }

  peek(): Buffer {
    if (!this.kek) throw new Error('LOCKED: 会话处于锁定状态，请先解锁');
    this.touch();
    return this.kek;
  }

  touch(): void {
    this.lastActivity = Date.now();
  }

  idleMs(): number {
    return this.lastActivity ? Date.now() - this.lastActivity : 0;
  }

  lock(): void {
    if (this.kek) this.kek.fill(0);
    this.kek = null;
  }
}

export const keyring = new Keyring();

/** 用 KEK 包裹一条 DEK */
export function wrapDek(kek: Buffer, dek: Buffer, aad: string): Buffer {
  return pack(seal(kek, dek, `wrap:${aad}`));
}

export function unwrapDek(kek: Buffer, wrapped: Buffer | Uint8Array, aad: string): Buffer {
  return open(kek, unpack(wrapped), `wrap:${aad}`);
}

/** 加密一条 secret：返回 { cipher, wrappedDek } */
export function encryptSecret(kek: Buffer, plaintext: string, aad: string): { cipher: Buffer; wrappedDek: Buffer } {
  const dek = crypto.randomBytes(KEY_LEN);
  const cipher = pack(seal(dek, plaintext, aad));
  const wrappedDek = wrapDek(kek, dek, aad);
  dek.fill(0);
  return { cipher, wrappedDek };
}

export function decryptSecret(kek: Buffer, cipher: Buffer | Uint8Array, wrappedDek: Buffer | Uint8Array, aad: string): string {
  const dek = unwrapDek(kek, wrappedDek, aad);
  try {
    return open(dek, unpack(cipher), aad).toString('utf8');
  } finally {
    dek.fill(0);
  }
}

/** 哨兵：验证口令对不对（GCM 报错不能当判据，DESIGN §11.2 解锁流程 4） */
export function makeSentinel(kek: Buffer): { cipher: Buffer; wrappedDek: Buffer } {
  return encryptSecret(kek, 'podchat-sentinel-v1', 'settings:sentinel');
}

export function checkSentinel(kek: Buffer, cipher: Buffer | Uint8Array, wrappedDek: Buffer | Uint8Array): boolean {
  try {
    return decryptSecret(kek, cipher, wrappedDek, 'settings:sentinel') === 'podchat-sentinel-v1';
  } catch {
    return false;
  }
}
