export type ResolvedClubAvatarAsset =
  | { readonly kind: "svg"; readonly xml: string }
  | { readonly kind: "raster"; readonly uri: string };

export const MAX_CLUB_AVATAR_RAW_CHARS = 512 * 1024;
const MAX_CLUB_AVATAR_EXPANDED_SVG_CHARS = 128 * 1024;
const MAX_CLUB_AVATAR_USE_EXPANSIONS = 64;

const EMBEDDED_RASTER_IMAGE_PATTERN =
  /<image\b[^>]*\b(?:xlink:)?href=(["'])(data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+)\1[^>]*\/?>/i;
const IMAGE_TAG_PATTERN = /<image\b/gi;
const NON_RASTER_DRAWING_ELEMENT_PATTERN =
  /<(?:path|circle|rect|ellipse|polygon|polyline|line|use|text|tspan|foreignObject)\b/i;
const METADATA_PATTERN = /<metadata\b[\s\S]*?<\/metadata>/gi;
const COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const DEFS_BLOCK_PATTERN = /<defs\b[^>]*>([\s\S]*?)<\/defs>/gi;
const USE_TAG_PATTERN = /<use\b([^>]*?)(?:\/>|>\s*<\/use>)/gi;

const SAFE_GROUP_ATTRS = [
  "transform",
  "opacity",
  "fill",
  "fill-rule",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "clip-path",
  "mask",
  "class",
] as const;

interface GroupDef {
  readonly attrs: Record<string, string>;
  readonly body: string;
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(raw)) !== null) {
    const key = match[1];
    const value = match[2] ?? match[3] ?? "";
    if (key) attrs[key] = value;
  }
  return attrs;
}

function extractGroupDefs(defsContent: string): Map<string, GroupDef> {
  const defs = new Map<string, GroupDef>();
  const openGroupPattern = /<g\b([^>]*)>/gi;
  let match: RegExpExecArray | null;

  while ((match = openGroupPattern.exec(defsContent)) !== null) {
    const rawAttrs = match[1] ?? "";
    const isSelfClosing = /\/\s*$/.test(rawAttrs);
    const attrs = parseAttributes(rawAttrs);
    const id = attrs.id;
    if (!id) continue;

    if (isSelfClosing) {
      defs.set(id, { attrs, body: "" });
      continue;
    }

    const contentStart = match.index + match[0].length;
    let depth = 1;
    let cursor = contentStart;
    const tagPattern = /<\/?g\b[^>]*>/gi;
    tagPattern.lastIndex = contentStart;

    let innerMatch: RegExpExecArray | null;
    while ((innerMatch = tagPattern.exec(defsContent)) !== null) {
      const token = innerMatch[0];
      if (token.startsWith("</")) {
        depth -= 1;
        if (depth === 0) {
          defs.set(id, { attrs, body: defsContent.slice(contentStart, innerMatch.index) });
          cursor = innerMatch.index + token.length;
          break;
        }
      } else if (!/\/>\s*$/.test(token)) {
        depth += 1;
      }
    }

    if (depth === 0 && cursor > openGroupPattern.lastIndex) {
      openGroupPattern.lastIndex = cursor;
    }
  }

  return defs;
}

function buildGroupTag(attrs: Record<string, string>, innerXml: string): string {
  const parts: string[] = [];
  const x = attrs.x ? Number.parseFloat(attrs.x) : 0;
  const y = attrs.y ? Number.parseFloat(attrs.y) : 0;
  const hasOffset = (Number.isFinite(x) && x !== 0) || (Number.isFinite(y) && y !== 0);
  const offsetTransform = hasOffset ? `translate(${x} ${y})` : "";
  const transform = [attrs.transform, offsetTransform].filter(Boolean).join(" ").trim();
  if (transform) parts.push(`transform="${escapeXmlAttr(transform)}"`);

  for (const key of SAFE_GROUP_ATTRS) {
    if (key === "transform") continue;
    const value = attrs[key];
    if (value) parts.push(`${key}="${escapeXmlAttr(value)}"`);
  }

  return parts.length > 0 ? `<g ${parts.join(" ")}>${innerXml}</g>` : `<g>${innerXml}</g>`;
}

function expandUses(
  fragment: string,
  defs: ReadonlyMap<string, GroupDef>,
  budget: { count: number },
  depth = 0,
  visited = new Set<string>(),
): string {
  if (depth > 12 || !fragment.includes("<use")) return fragment;

  return fragment.replace(USE_TAG_PATTERN, (_fullMatch, rawAttrs: string) => {
    const attrs = parseAttributes(rawAttrs);
    const href = attrs.href ?? attrs["xlink:href"];
    // 仅允许本地 `#id` 引用，丢弃外部或异常引用。
    if (!href?.startsWith("#")) return "";
    const id = href.slice(1);
    const def = defs.get(id);
    if (def === undefined || visited.has(id)) return "";

    budget.count += 1;
    if (budget.count > MAX_CLUB_AVATAR_USE_EXPANSIONS) {
      throw new Error("Avatar SVG <use> expansion limit exceeded");
    }

    const nextVisited = new Set(visited);
    nextVisited.add(id);
    const expandedBody = expandUses(def.body, defs, budget, depth + 1, nextVisited);
    const defWrapped = buildGroupTag(def.attrs, expandedBody);
    return buildGroupTag(attrs, defWrapped);
  });
}

/**
 * 仅用于受信任的内置 Club 头像包（`/avatars/v1/`）：
 * - `portrait` 类别仅包裹单张 base64 位图时直接拆出 data URI 交由 `expo-image` 渲染；
 * - DiceBear 矢量头像（`clay`/`thumbs`/`gaze`/`moods`）在预算内递归内联 `<use href="#...">`，
 *   使 `react-native-svg` 完整绘制五官并保留原 `<g>` 属性与 `<defs>` 裁剪定义。
 */
export function resolveClubAvatarSvg(xml: string): ResolvedClubAvatarAsset {
  if (xml.length > MAX_CLUB_AVATAR_RAW_CHARS) {
    throw new Error("Avatar SVG exceeds size limit");
  }
  const trimmed = xml.trimStart();
  if (!/^(?:<\?xml\b[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(trimmed)) {
    throw new Error("Avatar response is not valid SVG");
  }

  const imageCount = xml.match(IMAGE_TAG_PATTERN)?.length ?? 0;
  const rasterMatch = imageCount === 1 ? EMBEDDED_RASTER_IMAGE_PATTERN.exec(xml) : null;
  if (rasterMatch?.[2] && !NON_RASTER_DRAWING_ELEMENT_PATTERN.test(xml)) {
    return { kind: "raster", uri: rasterMatch[2] };
  }

  let cleaned = xml.replace(COMMENT_PATTERN, "").replace(METADATA_PATTERN, "");
  const defs = new Map<string, GroupDef>();
  let defsMatch: RegExpExecArray | null;
  DEFS_BLOCK_PATTERN.lastIndex = 0;
  while ((defsMatch = DEFS_BLOCK_PATTERN.exec(cleaned)) !== null) {
    const blockDefs = extractGroupDefs(defsMatch[1] ?? "");
    for (const [id, content] of blockDefs) {
      defs.set(id, content);
    }
  }

  if (cleaned.includes("<use")) {
    const defsPlaceholders: string[] = [];
    cleaned = cleaned.replace(DEFS_BLOCK_PATTERN, (block) => {
      const token = `__CLUB_DEFS_${defsPlaceholders.length}__`;
      defsPlaceholders.push(block);
      return token;
    });
    const budget = { count: 0 };
    cleaned = expandUses(cleaned, defs, budget);
    cleaned = cleaned.replace(
      /__CLUB_DEFS_(\d+)__/g,
      (_, index: string) => defsPlaceholders[Number(index)] ?? "",
    );
  }

  // `react-native-svg` 对 8 位透明十六进制解析不稳定，统一规范为 `none`。
  cleaned = cleaned.replace(/\bfill="#00000000"/gi, 'fill="none"');
  if (cleaned.length > MAX_CLUB_AVATAR_EXPANDED_SVG_CHARS) {
    throw new Error("Expanded avatar SVG exceeds size limit");
  }
  return { kind: "svg", xml: cleaned };
}
