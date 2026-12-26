import { splitFilePathPosition } from "./fileLinks.ts";

export interface MiddleTruncateOptions {
  readonly kind?: "auto" | "filename" | "path" | "url" | "text";
  readonly tail?: number;
}

type Options = MiddleTruncateOptions | number;

const COMPOUND_EXTENSION =
  /(?:\.tar\.(?:gz|bz2|xz|zst)|\.d\.[cm]?ts|\.(?:min|bundle)\.(?:css|js)|\.\p{L}[\p{L}\d]{0,11})$/iu;
const VERSION = /(?:^|[-_.])((?:v?\d+(?:\.\d+)+(?:[-.]\p{L}+[.\d]*)?|v\d+))$/iu;
const WORD_BREAK = /[-_./]/u;

function filenameTails(value: string) {
  const extension = COMPOUND_EXTENSION.exec(value);
  const suffix = extension && extension.index > 0 ? extension[0] : "";
  const stem = value.slice(0, value.length - suffix.length);
  const variant = VERSION.exec(stem)?.[1] ?? /[-_]([\p{L}\d]{2,16})$/u.exec(stem)?.[1];
  return { tail: (variant ?? "") + suffix, suffix };
}

function legacyTail(chars: string[], explicit?: number): number {
  const slash = chars.lastIndexOf("/");
  const segment = chars.length - slash - 1;
  const keep = explicit ?? (slash > 0 && segment > 0 && segment <= 16 ? segment : 10);
  if (!Number.isFinite(keep) || keep <= 0 || chars.length <= keep + 4) return 0;
  const cut = chars.length - Math.trunc(keep);
  if (explicit !== undefined || WORD_BREAK.test(chars[cut - 1]!)) return chars.length - cut;
  for (let index = cut + 1; index <= chars.length - 4; index++) {
    if (WORD_BREAK.test(chars[index - 1]!)) return chars.length - index;
  }
  for (let index = cut - 1; index >= chars.length - 16 && index > 4; index--) {
    if (WORD_BREAK.test(chars[index - 1]!)) return chars.length - index;
  }
  return chars.length - cut;
}

function protectedParts(value: string, kind: MiddleTruncateOptions["kind"]) {
  if (kind === "url") {
    try {
      const url = new URL(value);
      if (!/^https?:$/u.test(url.protocol) || !url.host || url.username || url.password) {
        return null;
      }
      const origin = /^https?:\/\/[^/?#]+/i.exec(value)?.[0];
      if (!origin) return null;
      const clean = value.split(/[?#]/u, 1)[0]!.replace(/\/+$/u, "");
      const tail =
        /(?:^|\/)((?:pull|issues)\/\d+)\/?$/u.exec(clean.slice(origin.length))?.[1] ??
        clean.slice(origin.length).split("/").filter(Boolean).at(-1) ??
        "";
      return {
        clean,
        prefix: origin + (tail ? "/" : ""),
        tail,
        suffix: tail,
      };
    } catch {
      return null;
    }
  }
  if (kind === "path") {
    const { path } = splitFilePathPosition(value);
    const position = value.slice(path.length);
    const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const filename = path.slice(separator + 1);
    const prefix =
      /^(?:[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]|[a-z]:[\\/]|~?[\\/]|\.{1,2}[\\/]|[^\\/]+[\\/])/iu.exec(
        path,
      )?.[0] ?? "";
    return {
      clean: value,
      prefix: separator >= prefix.length - 1 ? prefix : "",
      tail: filename + position,
      suffix: filenameTails(filename).suffix + position,
    };
  }
  if (kind === "filename") return { clean: value, prefix: "", ...filenameTails(value) };
  return null;
}

export function splitForMiddleTruncate(
  value: string,
  options?: Options,
): { head: string; tail: string } | null {
  const { kind = "auto", tail } = typeof options === "number" ? { tail: options } : (options ?? {});
  const parts = tail === undefined ? protectedParts(value, kind) : null;
  const chars = Array.from(parts?.clean ?? value);
  const keep = parts?.tail ? Array.from(parts.tail).length : legacyTail(chars, tail);
  if (keep <= 0 || keep >= chars.length) return null;
  return { head: chars.slice(0, -keep).join(""), tail: chars.slice(-keep).join("") };
}

export function truncateMiddleText(value: string, maxChars: number, options?: Options): string {
  const limit = Math.floor(maxChars);
  if (!(limit > 0)) return "";
  const chars = Array.from(value);
  if (chars.length <= limit) return value;
  if (limit === 1) return "…";
  const { kind = "auto", tail } = typeof options === "number" ? { tail: options } : (options ?? {});
  const parts = tail === undefined ? protectedParts(value, kind) : null;
  const clean = Array.from(parts?.clean ?? value);
  const budget = limit - 1;
  if (parts?.clean !== undefined && clean.length <= budget) return parts.clean + "…";

  const preferredTail = Array.from(parts?.tail ?? "");
  const suffix = Array.from(parts?.suffix ?? "");
  const prefix = Array.from(parts?.prefix ?? "");
  if (kind === "url" && prefix.length + preferredTail.length > budget && parts) {
    const host = prefix.join("").replace(/^https?:\/\//iu, "");
    prefix.splice(0, prefix.length, ...Array.from(host));
  }
  const minimumHead = Math.min(
    prefix.length || 1,
    Math.max(1, budget - preferredTail.length, Math.floor(budget / 2)),
  );
  const tailBudget = budget - minimumHead;
  let keep = preferredTail.length || legacyTail(clean, tail) || Math.ceil(budget / 2);
  if (keep > tailBudget && suffix.length > 0 && suffix.length <= tailBudget) keep = suffix.length;
  keep = Math.min(keep, tailBudget);
  if (suffix.length >= budget && kind !== "url") keep = budget;
  const head = (kind === "url" && preferredTail.length > 0 ? prefix : clean)
    .slice(0, budget - keep)
    .join("");
  const end = preferredTail.length > 0 ? preferredTail : clean;
  return head + "…" + (keep > 0 ? end.slice(-keep).join("") : "");
}
