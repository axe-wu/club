import type { HubTaskRecap } from "./clubHub.ts";

// 群任务完成时的回告卡只在 Hub 生成一次：取负责 Agent 的最终回复按固定规则整理，不再调用模型。
// 各端只展示 Hub 落库的这一张卡，内容一致。

const TITLE_MAX_CHARS = 32;
const RESULT_MAX_CHARS = 80;
const LINE_MAX_CHARS = 160;
const SECTION_MAX_LINES = 4;

type RecapSection = "verification" | "delivery" | "remaining";

const SECTION_PATTERNS: ReadonlyArray<readonly [RecapSection, RegExp]> = [
  [
    "remaining",
    /遗留|待办|后续|未完成|待处理|待确认|风险|阻塞|remaining|todo|follow[- ]?ups?|next steps?/i,
  ],
  ["verification", /验证|测试|验收|检查|verification|verified|tests?|checks?/i],
  ["delivery", /交付|产出|产物|变更|改动|PR\b|pull requests?|deliver(?:y|ables?)|changes?/i],
];

function clipChars(value: string, limit: number): string {
  const chars = Array.from(value.trim());
  return chars.length > limit
    ? `${chars
        .slice(0, limit - 1)
        .join("")
        .trimEnd()}…`
    : value.trim();
}

function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)、]\s+)/, "")
    .replace(/(\*{1,3}|_{2,3}|~~)(?=\S)(.+?)\1/g, "$2")
    .replace(/`/g, "")
    .trim();
}

/** 标题行：Markdown 标题、整行加粗，或以冒号结尾的短行。 */
function headingSection(line: string): RecapSection | null | undefined {
  const trimmed = line.trim();
  const isHeading =
    /^#{1,6}\s+\S/.test(trimmed) ||
    /^(\*\*|__)[^*_]+\1[:：]?$/.test(trimmed) ||
    (/[:：]$/.test(trimmed) && Array.from(trimmed).length <= 24 && !/^[-*+]\s/.test(trimmed));
  if (!isHeading) return undefined;
  const text = plainLine(trimmed).replace(/[:：]$/, "");
  for (const [section, pattern] of SECTION_PATTERNS) {
    if (pattern.test(text)) return section;
  }
  return null;
}

/**
 * 用任务标题和负责 Agent 的最终回复生成回告卡：结论取正文首个有效句，标题下的列表按
 * 「验证／交付／遗留」归组，回复附带的 PR 链接补进交付。
 */
export function buildClubTaskRecap(input: {
  readonly taskTitle: string | null;
  readonly replyText: string;
  readonly pullRequestUrls?: ReadonlyArray<string>;
}): HubTaskRecap {
  const title = clipChars(input.taskTitle || "任务已完成", TITLE_MAX_CHARS) || "任务已完成";
  const sections: Record<RecapSection, string[]> = {
    verification: [],
    delivery: [],
    remaining: [],
  };
  let result = "";
  let current: RecapSection | null = null;
  const lines = input.replyText.replace(/```[\s\S]*?```/g, " ").split(/\r?\n/);
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const heading = headingSection(raw);
    if (heading !== undefined) {
      current = heading;
      // 未归组的标题（如「## 已修复导出」）本身常是结论。
      if (heading === null && !result) result = plainLine(raw).replace(/[:：]$/, "");
      continue;
    }
    const text = plainLine(raw);
    if (!text) continue;
    if (current !== null) {
      const list = sections[current];
      const line = clipChars(text, LINE_MAX_CHARS);
      if (list.length < SECTION_MAX_LINES && !list.includes(line)) list.push(line);
      continue;
    }
    if (!result) result = text;
  }
  for (const url of input.pullRequestUrls ?? []) {
    const delivery = sections.delivery;
    if (url.length > LINE_MAX_CHARS || delivery.some((line) => line.includes(url))) continue;
    if (delivery.length < SECTION_MAX_LINES) delivery.push(url);
  }
  const firstSentence = result.match(/^[^。！？!?]+[。！？!?]?/)?.[0] ?? result;
  return {
    title,
    result: clipChars(firstSentence, RESULT_MAX_CHARS) || "任务已完成",
    verification: sections.verification,
    delivery: sections.delivery,
    remaining: sections.remaining,
  };
}

/** 根据任务房 ID 与完成时间戳生成确定性的回告 clientMsgId（同一完成周期内幂等，重开再完成自动换新）。 */
export function buildTaskRecapClientMsgId(roomId: string, updatedAt: string): string {
  const input = `${roomId}:${updatedAt}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `recap_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}
