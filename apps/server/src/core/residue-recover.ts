// 工具调用残渣解析恢复（v1.10.0 · R2b）：手写 O(N) 线性扫描器 + 仅 L0 零费只读双闸 + 严格 Schema Coercion
//
// Created by Zhiyu
// Executive Produced by June
import type { ToolSchema } from '../providers/types.js';
import { buildCodeMask, findFirstMarker, RESIDUE_MARKERS, splitResiduePrefix } from './residue.js';
import type { ParsedToolCall } from './turn/types.js';

/** 单 turn 内通过残渣恢复执行工具的硬上限 */
export const MAX_RECOVER_ROUNDS = 2;

/** 单跳允许解析的最大残渣工具调用数 */
export const MAX_RECOVER_CALLS_PER_HOP = 4;

/** 单个 string 参数允许的最大字符数 */
export const MAX_RECOVER_STRING_ARG_CHARS = 4096;

/** 首版唯一允许自动恢复的工具白名单：L0 纯只读、零外部费用（9 个） */
export const RECOVER_READONLY_ZERO_COST: ReadonlySet<string> = new Set([
  'memory_search',
  'memory_grep',
  'read_file',
  'stat',
  'list_dir',
  'list_stickers',
  'search_files',
  'grep_file',
  'read_attachment',
]);

export type ResidueRecoverReason =
  | 'disallowed_tool'
  | 'invalid_args'
  | 'malformed'
  | 'recover_limit'
  | 'tool_budget'
  | 'http_400_after_recover';

export type ParseResidueResult =
  | { kind: 'none' }
  | {
      kind: 'rejected';
      reason: 'malformed' | 'disallowed_tool' | 'invalid_args';
      detail?: string;
      rejectedTool?: string;
    }
  | { kind: 'recovered'; calls: ParsedToolCall[]; cleanPrefix: string };

const OPEN_TOOL_CALL = '<tool_call>';
const CLOSE_TOOL_CALL = '</tool_call>';
const OPEN_ARG_KEY = '<arg_key>';
const CLOSE_ARG_KEY = '</arg_key>';
const OPEN_ARG_VALUE = '<arg_value>';
const CLOSE_ARG_VALUE = '</arg_value>';

const NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

function skipWs(s: string, pos: number): number {
  while (pos < s.length) {
    const ch = s.charCodeAt(pos);
    if (ch === 32 || ch === 9 || ch === 13 || ch === 10) pos++;
    else break;
  }
  return pos;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentContinue(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function readIdent(s: string, pos: number): { name: string; next: number } {
  if (pos >= s.length || !isIdentStart(s.charCodeAt(pos))) {
    return { name: '', next: pos };
  }
  let end = pos + 1;
  while (end < s.length && isIdentContinue(s.charCodeAt(end))) {
    end++;
  }
  return { name: s.slice(pos, end), next: end };
}

type RawBlock = {
  name: string;
  argsRaw: Map<string, string>;
  argsChars: number;
};

type ScanArgsResult =
  | { ok: true; argsRaw: Map<string, string>; argsChars: number; next: number }
  | { ok: false; detail: string };

function scanArgPairs(
  input: string,
  startPos: number,
  mask: Uint8Array,
  requireAtLeastOne: boolean,
): ScanArgsResult {
  const argsRaw = new Map<string, string>();
  let pos = startPos;
  let argsChars = 0;

  while (pos < input.length) {
    pos = skipWs(input, pos);
    if (pos >= input.length) return { ok: false, detail: 'unclosed_tool_call' };
    if (mask[pos] === 1) return { ok: false, detail: 'entered_code_region' };

    if (input.startsWith(CLOSE_TOOL_CALL, pos)) {
      if (requireAtLeastOne && argsRaw.size === 0) {
        return { ok: false, detail: 'missing_arg_pairs' };
      }
      return { ok: true, argsRaw, argsChars, next: pos + CLOSE_TOOL_CALL.length };
    }

    if (!input.startsWith(OPEN_ARG_KEY, pos)) {
      return { ok: false, detail: 'expected_arg_key_or_close' };
    }

    const keyStart = pos + OPEN_ARG_KEY.length;
    const keyEnd = input.indexOf(CLOSE_ARG_KEY, keyStart);
    if (keyEnd < 0) return { ok: false, detail: 'unclosed_arg_key' };

    const key = input.slice(keyStart, keyEnd).trim();
    if (!key || key.includes('<') || key.includes('>')) {
      return { ok: false, detail: 'invalid_arg_key' };
    }
    if (argsRaw.has(key)) {
      return { ok: false, detail: `duplicate_arg_key:${key}` };
    }

    pos = skipWs(input, keyEnd + CLOSE_ARG_KEY.length);
    if (pos >= input.length || mask[pos] === 1 || !input.startsWith(OPEN_ARG_VALUE, pos)) {
      return { ok: false, detail: 'expected_arg_value' };
    }

    const valStart = pos + OPEN_ARG_VALUE.length;
    const valEnd = input.indexOf(CLOSE_ARG_VALUE, valStart);
    if (valEnd < 0) return { ok: false, detail: 'unclosed_arg_value' };

    const val = input.slice(valStart, valEnd);
    if (RESIDUE_MARKERS.some((m) => val.includes(m))) {
      return { ok: false, detail: 'residue_marker_in_arg_value' };
    }

    argsRaw.set(key, val);
    argsChars += key.length + val.length;
    pos = valEnd + CLOSE_ARG_VALUE.length;
  }

  return { ok: false, detail: 'unclosed_tool_call' };
}

type SchemaProp = {
  type?: string;
  enum?: unknown[];
};

type SchemaObj = {
  properties?: Record<string, SchemaProp>;
  required?: string[];
};

function coerceAndValidateArgs(
  toolName: string,
  schema: ToolSchema,
  argsRaw: Map<string, string>,
): { ok: true; args: Record<string, unknown> } | { ok: false; detail: string } {
  const params = (schema.parameters ?? {}) as SchemaObj;
  const props = params.properties ?? {};
  const required = Array.isArray(params.required) ? params.required : [];

  for (const reqKey of required) {
    if (!argsRaw.has(reqKey)) {
      return { ok: false, detail: `missing_required:${toolName}.${reqKey}` };
    }
  }

  const args: Record<string, unknown> = {};
  for (const [key, rawVal] of argsRaw.entries()) {
    const prop = props[key];
    if (!prop) {
      return { ok: false, detail: `unknown_arg:${toolName}.${key}` };
    }

    const expectedType = prop.type;
    if (expectedType === 'string') {
      if (rawVal.length > MAX_RECOVER_STRING_ARG_CHARS) {
        return { ok: false, detail: `string_too_long:${toolName}.${key}` };
      }
      if (Array.isArray(prop.enum) && !prop.enum.includes(rawVal)) {
        return { ok: false, detail: `invalid_enum:${toolName}.${key}` };
      }
      args[key] = rawVal;
      continue;
    }

    if (expectedType === 'number' || expectedType === 'integer') {
      const trimmed = rawVal.trim();
      if (!trimmed || !NUMBER_RE.test(trimmed)) {
        return { ok: false, detail: `invalid_number:${toolName}.${key}` };
      }
      const num = Number(trimmed);
      if (!Number.isFinite(num)) {
        return { ok: false, detail: `non_finite_number:${toolName}.${key}` };
      }
      if (expectedType === 'integer' && !Number.isInteger(num)) {
        return { ok: false, detail: `non_integer:${toolName}.${key}` };
      }
      if (Array.isArray(prop.enum) && !prop.enum.includes(num)) {
        return { ok: false, detail: `invalid_enum:${toolName}.${key}` };
      }
      args[key] = num;
      continue;
    }

    if (expectedType === 'boolean') {
      const trimmed = rawVal.trim();
      if (trimmed !== 'true' && trimmed !== 'false') {
        return { ok: false, detail: `invalid_boolean:${toolName}.${key}` };
      }
      args[key] = trimmed === 'true';
      continue;
    }

    return { ok: false, detail: `unsupported_arg_type:${toolName}.${key}` };
  }

  return { ok: true, args };
}

/**
 * 手写 O(N) 线性扫描解析 GLM `<arg_key>/<arg_value>` 工具调用残渣。
 *
 * - 仅支持形态 A（无 `<tool_call>` 开头，须至少 1 对参数）与形态 B（带 `<tool_call>` 包装，允许零参）；
 * - 显式拒收 `<tool_call>{json}</tool_call>`、重复 `<arg_key>`、参数值内含任意残渣标记、多余闭合标签或尾随正文；
 * - 双闸白名单（`RECOVER_READONLY_ZERO_COST` ∧ `allowedTools`）与严格 Schema 校验/类型转换，任一不过整跳拒绝。
 */
export function parseToolResidue(
  input: string,
  allowedTools: readonly ToolSchema[],
  hopIndex = 0,
): ParseResidueResult {
  if (!input || !input.includes('<')) return { kind: 'none' };
  const mask = buildCodeMask(input);
  const hit = findFirstMarker(input, mask);
  if (!hit) return { kind: 'none' };

  const { safePrefix, trailingToolName, toolNameStart } = splitResiduePrefix(input, hit.at);

  let pos: number;
  if (hit.marker === OPEN_TOOL_CALL) {
    pos = hit.at;
  } else if (hit.marker === OPEN_ARG_KEY && trailingToolName.length > 0) {
    pos = toolNameStart;
  } else {
    return { kind: 'rejected', reason: 'malformed', detail: 'unexpected_leading_marker' };
  }

  const rawBlocks: RawBlock[] = [];
  while (pos < input.length) {
    pos = skipWs(input, pos);
    if (pos >= input.length) break;
    if (mask[pos] === 1) {
      return { kind: 'rejected', reason: 'malformed', detail: 'entered_code_region' };
    }
    if (rawBlocks.length >= MAX_RECOVER_CALLS_PER_HOP) {
      return { kind: 'rejected', reason: 'malformed', detail: 'too_many_calls' };
    }

    if (input.startsWith(OPEN_TOOL_CALL, pos)) {
      // 形态 B：<tool_call>tool_name ... </tool_call>（允许零参，不支持 JSON 变体）
      pos = skipWs(input, pos + OPEN_TOOL_CALL.length);
      const ident = readIdent(input, pos);
      if (!ident.name) {
        return { kind: 'rejected', reason: 'malformed', detail: 'invalid_wrapped_tool_name' };
      }
      const scanned = scanArgPairs(input, ident.next, mask, false);
      if (!scanned.ok) {
        return { kind: 'rejected', reason: 'malformed', detail: scanned.detail };
      }
      rawBlocks.push({ name: ident.name, argsRaw: scanned.argsRaw, argsChars: scanned.argsChars });
      pos = scanned.next;
    } else {
      // 形态 A：tool_name<arg_key>...</arg_value></tool_call>（须至少 1 对参数）
      const ident = readIdent(input, pos);
      if (!ident.name) {
        return { kind: 'rejected', reason: 'malformed', detail: 'invalid_bare_tool_name' };
      }
      const scanned = scanArgPairs(input, ident.next, mask, true);
      if (!scanned.ok) {
        return { kind: 'rejected', reason: 'malformed', detail: scanned.detail };
      }
      rawBlocks.push({ name: ident.name, argsRaw: scanned.argsRaw, argsChars: scanned.argsChars });
      pos = scanned.next;
    }
  }

  pos = skipWs(input, pos);
  if (pos < input.length) {
    return { kind: 'rejected', reason: 'malformed', detail: 'trailing_garbage' };
  }
  if (rawBlocks.length === 0 || rawBlocks.length > MAX_RECOVER_CALLS_PER_HOP) {
    return { kind: 'rejected', reason: 'malformed', detail: 'invalid_block_count' };
  }

  const toolMap = new Map<string, ToolSchema>();
  for (const t of allowedTools) toolMap.set(t.name, t);

  // 双闸白名单校验：整跳任一不通过即拒绝整跳
  for (const b of rawBlocks) {
    if (!RECOVER_READONLY_ZERO_COST.has(b.name) || !toolMap.has(b.name)) {
      return { kind: 'rejected', reason: 'disallowed_tool', rejectedTool: b.name };
    }
  }

  // Schema 校验与 Coercion：整跳任一不通过即拒绝整跳
  const calls: ParsedToolCall[] = [];
  for (let idx = 0; idx < rawBlocks.length; idx++) {
    const b = rawBlocks[idx]!;
    const schema = toolMap.get(b.name)!;
    const checked = coerceAndValidateArgs(b.name, schema, b.argsRaw);
    if (!checked.ok) {
      return { kind: 'rejected', reason: 'invalid_args', detail: checked.detail };
    }
    calls.push({
      id: `recover_${hopIndex}_${idx}`,
      name: b.name,
      args: checked.args,
      argsOk: true,
      argsChars: b.argsChars,
    });
  }

  return { kind: 'recovered', calls, cleanPrefix: safePrefix };
}
