import { charPinyinInitial } from "./clubPinyin.ts";

const CLUB_TASK_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,5}$/;
export const CLUB_LEASE_TASK_KEY = "LEASE";
const CLUB_PERSONAL_TASK_PREFIX = "MY";
const CLUB_RESERVED_TASK_KEYS: ReadonlySet<string> = new Set([
  CLUB_PERSONAL_TASK_PREFIX,
  CLUB_LEASE_TASK_KEY,
]);

const GROUP_NAME_NOISE_SUFFIXES = [
  "沟通群",
  "讨论群",
  "协作群",
  "交流群",
  "工作群",
  "微信群",
  "通知群",
  "群聊",
  "沟通",
  "讨论",
  "群",
  "聊",
];

/** 校验并规范化群短码（2~6 位大写字母数字、字母开头，排除系统保留词 MY / LEASE）。 */
export function normalizeClubGroupTaskKey(raw: string): string | null {
  const normalized = raw.normalize("NFKC").trim().toUpperCase();
  if (!CLUB_TASK_KEY_PATTERN.test(normalized)) return null;
  if (CLUB_RESERVED_TASK_KEYS.has(normalized)) return null;
  return normalized;
}

/** 校验任意任务短码（允许系统保留的 LEASE）。 */
export function normalizeClubTaskKey(raw: string): string | null {
  const normalized = raw.normalize("NFKC").trim().toUpperCase();
  return CLUB_TASK_KEY_PATTERN.test(normalized) ? normalized : null;
}

function stripGroupNoiseSuffix(name: string): string {
  const trimmed = name.trim();
  for (const suffix of GROUP_NAME_NOISE_SUFFIXES) {
    if (trimmed.endsWith(suffix)) {
      const rest = trimmed.slice(0, -suffix.length).trim();
      if (Array.from(rest).length >= 2) {
        return rest;
      }
    }
  }
  return trimmed;
}

/**
 * 从群名称派生 2~6 位大写群短码基底：
 * 1. 含 ≥2 位英文单词（字母开头）时优先取首个英文词（如 "club开发群" -> "CLUB"）；
 * 2. 纯中文先去常见末尾「群/沟通群」再取拼音首字母（如 "财务报销沟通群" -> "CWBX"）；
 * 3. 不足 2 位或命中保留词时回退 "GRP"。
 */
export function deriveClubGroupTaskKeyBase(groupName: string | null | undefined): string {
  const raw = (groupName ?? "").normalize("NFKC").trim();
  if (raw.length === 0) return "GRP";

  const englishWordMatch = /[A-Za-z][A-Za-z0-9]{1,}/u.exec(raw);
  if (englishWordMatch) {
    const candidate = englishWordMatch[0].toUpperCase().slice(0, 6);
    if (normalizeClubGroupTaskKey(candidate) !== null) {
      return candidate;
    }
  }

  const cleaned = stripGroupNoiseSuffix(raw);
  let letters = "";
  for (const char of cleaned) {
    if (/[A-Za-z0-9]/u.test(char)) {
      letters += char.toUpperCase();
    } else {
      const initial = charPinyinInitial(char);
      if (initial) letters += initial.toUpperCase();
    }
    if (letters.length >= 6) break;
  }

  // 保证首字符是字母（去掉开头纯数字前缀）
  const alphaStart = letters.replace(/^[0-9]+/u, "").slice(0, 6);
  if (alphaStart.length >= 2 && normalizeClubGroupTaskKey(alphaStart) !== null) {
    return alphaStart;
  }

  return "GRP";
}

/** 根据基底与冲突重试次数生成候选群短码（attempt=0 用基底，attempt>=1 顺延加数字 2, 3...，最长 6 位）。 */
export function generateClubGroupTaskKeyCandidate(base: string, attempt: number): string {
  const safeBase = normalizeClubGroupTaskKey(base) ?? "GRP";
  if (attempt <= 0) return safeBase;
  const suffix = String(attempt + 1);
  if (suffix.length >= 6) {
    return `G${suffix.slice(-5)}`;
  }
  const prefix = safeBase.slice(0, Math.max(1, 6 - suffix.length));
  const candidate = `${prefix}${suffix}`;
  return normalizeClubGroupTaskKey(candidate) ?? `G${suffix}`;
}

export interface ClubHubTaskCodeInput {
  readonly taskKey?: string | null | undefined;
  readonly groupTaskSeq?: number | null | undefined;
  readonly taskNumber?: number | null | undefined;
  readonly parentRoomId?: string | null | undefined;
}

const isClubTaskNumber = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/**
 * 任务兜底编号（个人任务「任务 #N」，无群短码/群内序号的旧群任务回退「群任务 #N」）。
 * 群任务请优先使用 {@link formatClubHubTaskCode}（如 `CLUB-16`）。
 */
export function formatClubTaskDisplayCode(
  kind: "local" | "group",
  taskNumber: number | null | undefined,
): string | null {
  if (!isClubTaskNumber(taskNumber)) return null;
  return kind === "group" ? `群任务 #${taskNumber}` : `任务 #${taskNumber}`;
}

/** 群短码 + 群内序号（如 `CLUB-16`）；缺短码或序号时返回 null。 */
export function formatClubHubTaskShortCode(
  room: ClubHubTaskCodeInput,
  parentTaskKey?: string | null,
): string | null {
  const key = room.taskKey ?? parentTaskKey ?? null;
  const seq = room.groupTaskSeq ?? null;
  return key && isClubTaskNumber(seq) ? `${key}-${seq}` : null;
}

/**
 * Hub 群任务的权威编号：
 * - 有群短码与群内序号时返回 `CLUB-16`；
 * - 历史未回填或缺少短码时回退 `群#16`。
 */
export function formatClubHubTaskCode(
  room: ClubHubTaskCodeInput,
  parentTaskKey?: string | null,
): string | null {
  const shortCode = formatClubHubTaskShortCode(room, parentTaskKey);
  if (shortCode !== null) return shortCode;
  if (isClubTaskNumber(room.taskNumber)) {
    return `群#${room.taskNumber}`;
  }
  return null;
}

/** Label for an older group task in Hub notices and tool responses. */
export function formatClubHubTaskDisplayCode(room: ClubHubTaskCodeInput): string | null {
  return formatClubHubTaskShortCode(room) ?? formatClubTaskDisplayCode("group", room.taskNumber);
}

export type ParsedClubTaskCodeQuery =
  | { readonly kind: "dm"; readonly taskNumber: number }
  | { readonly kind: "group_key"; readonly taskKey: string; readonly groupTaskSeq: number }
  | { readonly kind: "hub_legacy"; readonly taskNumber: number }
  | { readonly kind: "ambiguous_number"; readonly taskNumber: number };

const parsePositiveSafeInt = (digits: string): number | null => {
  const num = Number(digits);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
};

/** 解析纯正整数任务号（如 `"111"`），供任务查询优先按编号精确命中并短路全文检索。 */
export function parseBareClubTaskNumber(rawQuery: string): number | null {
  const trimmed = rawQuery.normalize("NFKC").trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) return null;
  return parsePositiveSafeInt(trimmed);
}

/** 解析任务编号查询（任务 #N/MY-N/私#N、CLUB-N/LEASE-N、群任务 #N/群#N/G-N 与裸 #N），非编号返回 null。 */
export function parseClubTaskCodeQuery(rawQuery: string): ParsedClubTaskCodeQuery | null {
  const trimmed = rawQuery.normalize("NFKC").trim();
  if (!trimmed) return null;

  const personalMatch = /^(?:my[-#\s]?|私#?|个人#?|(?:task|任务)\s*#)([1-9]\d*)$/iu.exec(trimmed);
  if (personalMatch) {
    const num = parsePositiveSafeInt(personalMatch[1]!);
    return num === null ? null : { kind: "dm", taskNumber: num };
  }

  // 「群任务 #N」/「Group task #N」是界面展示的群任务编号（Hub taskNumber）。
  const legacyHubMatch = /^(?:群#?|g[-#]|(?:group\s*task|群任务)\s*#)([1-9]\d*)$/iu.exec(trimmed);
  if (legacyHubMatch) {
    const num = parsePositiveSafeInt(legacyHubMatch[1]!);
    return num === null ? null : { kind: "hub_legacy", taskNumber: num };
  }

  const keyedMatch = /^([A-Za-z][A-Za-z0-9]{1,5})[-#]([1-9]\d*)$/u.exec(trimmed);
  if (keyedMatch) {
    const taskKey = keyedMatch[1]!.toUpperCase();
    const num = parsePositiveSafeInt(keyedMatch[2]!);
    if (num === null) return null;
    if (taskKey === CLUB_PERSONAL_TASK_PREFIX) {
      return { kind: "dm", taskNumber: num };
    }
    return {
      kind: "group_key",
      taskKey,
      groupTaskSeq: num,
    };
  }

  const bareNumberMatch = /^#([1-9]\d*)$/u.exec(trimmed);
  if (bareNumberMatch) {
    const num = parsePositiveSafeInt(bareNumberMatch[1]!);
    return num === null ? null : { kind: "ambiguous_number", taskNumber: num };
  }

  return null;
}
