import { isLocalLoopbackHost, normalizeHostname } from "./hostClassification.ts";

// `URL.parse` and `URL.canParse` are missing before Safari 17/18, and client code ships unpolyfilled.
export function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

export function clubWebBase(raw?: string): string | null {
  if (!raw?.trim()) return null;
  const url = parseUrl(raw.trim());
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    isLocalLoopbackHost(url.hostname) ||
    normalizeHostname(url.hostname).endsWith(".localhost")
  )
    return null;
  return url.href.replace(/\/+$/, "");
}

export function resolveClubWebUrl(raw?: string): string {
  if (!raw?.trim()) return "";
  const base = clubWebBase(raw);
  if (!base)
    throw new Error("CLUB_WEB_URL must be an HTTPS website reachable from your other devices.");
  return base;
}

export type InlineTextSegment =
  | { readonly kind: "text"; readonly value: string; readonly offset: number }
  | {
      readonly kind: "link";
      readonly url: string;
      readonly label: string;
      readonly offset: number;
    };

const HTTP_URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g;

function countChar(value: string, target: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === target) count += 1;
  }
  return count;
}

/** 将纯文本中的 http(s) URL 拆分为片段，正确截断中文标点/字符并保留成对括号 URL。 */
export function splitTextWithLinks(text: string): readonly InlineTextSegment[] {
  const segments: InlineTextSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(HTTP_URL_PATTERN)) {
    const start = match.index ?? 0;
    let url = match[0]!;
    let trailing = "";
    while (url.length > 0) {
      const last = url[url.length - 1]!;
      const unmatchedClosingParen = last === ")" && countChar(url, ")") > countChar(url, "(");
      if (/[.,;:!?]/.test(last) || unmatchedClosingParen) {
        trailing = last + trailing;
        url = url.slice(0, -1);
      } else {
        break;
      }
    }
    if (start > lastIndex) {
      segments.push({ kind: "text", value: text.slice(lastIndex, start), offset: lastIndex });
    }
    if (url) {
      segments.push({ kind: "link", url, label: url, offset: start });
    }
    if (trailing) {
      segments.push({ kind: "text", value: trailing, offset: start + url.length });
    }
    lastIndex = start + match[0]!.length;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", value: text.slice(lastIndex), offset: lastIndex });
  }
  return segments.length > 0 ? segments : [{ kind: "text", value: text, offset: 0 }];
}
