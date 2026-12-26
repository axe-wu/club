import {
  splitForMiddleTruncate as splitSharedMiddleTruncate,
  type MiddleTruncateOptions,
} from "@t3tools/shared/middleTruncate";
import { type ComponentProps, useLayoutEffect, useRef } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

export function MiddleTruncate({
  value,
  kind = "auto",
  tail,
  showTitle = true,
  variant = "default",
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & {
  value: string;
  kind?: MiddleTruncateOptions["kind"];
  tail?: number;
  showTitle?: boolean;
  variant?: "default" | "cap-aligned";
}) {
  const raw = splitSharedMiddleTruncate(value, tail !== undefined ? tail : { kind });
  const split = raw && collapseSegments(raw);
  const minTail = split ? fallbackExtensionTail(split.tail, kind) : undefined;
  const headRef = useRef<HTMLSpanElement>(null);
  const head = split?.head;
  const tailText = split?.tail;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fits the head span's DOM text and refits it through a ResizeObserver
  useLayoutEffect(() => {
    const element = headRef.current;
    // A new head or tail can keep the same box size, so refit here, not only on resize.
    if (!element || head === undefined || tailText === undefined) return;
    const sibling = element.nextElementSibling;
    if (sibling instanceof HTMLElement) {
      sibling.dataset.fullTail = tailText;
      if (minTail !== undefined) sibling.dataset.minTail = minTail;
      else delete sibling.dataset.minTail;
    }
    scheduleFit(element);
    const parent = element.parentElement;
    return observeResize(parent ? [element, parent] : element, () => scheduleFit(element));
  }, [head, tailText, minTail]);
  return (
    <span
      {...(showTitle ? { title: value } : {})}
      className={cn(
        "inline-flex min-w-0 max-w-full overflow-hidden whitespace-nowrap",
        variant === "cap-aligned" &&
          // Padding keeps descenders inside the box, so the cut does not clip them.
          "overflow-x-clip overflow-y-visible [&>span]:[text-box:trim-both_cap_alphabetic] [&>span]:-mb-1 [&>span]:pb-1 [&>span]:overflow-x-clip [&>span]:overflow-y-visible",
        className,
      )}
      {...props}
    >
      {split ? (
        <>
          {/* The tail carries the ellipsis so it sits flush; a CSS ellipsis leaves a ragged gap. */}
          <span ref={headRef} className="peer min-w-0 overflow-hidden whitespace-pre">
            {split.head}
          </span>
          <span
            data-full-tail={split.tail}
            data-min-tail={minTail}
            className="shrink-0 whitespace-pre peer-data-overflow:before:content-['…']"
          >
            {split.tail}
          </span>
        </>
      ) : (
        // Keyed so React does not reuse the head node and its imperative clip.
        <span key="whole" className="min-w-0 truncate">
          {value}
        </span>
      )}
    </span>
  );
}

// 窄容器连完整尾段都放不下时，退化为保留复合扩展名（或末尾 :行:列），避免后缀被右裁。
const MIN_SUFFIX_PATTERN =
  /((?:\.tar\.(?:gz|bz2|xz|zst)|\.d\.[cm]?ts|\.(?:min|bundle)\.(?:css|js)|\.\p{L}[\p{L}\d]{0,11})(?::\d+(?::\d+)?)?)$/iu;

function fallbackExtensionTail(
  fullTail: string,
  kind: MiddleTruncateOptions["kind"],
): string | undefined {
  if (kind === "url" || kind === "text") return undefined;
  const match = MIN_SUFFIX_PATTERN.exec(fullTail);
  if (!match) return undefined;
  const suffix = match[1]!;
  return suffix.length < fullTail.length ? suffix : undefined;
}

// 同一批标题的测量和写入分组执行，避免每一行都触发重新布局。
const pendingFits = new Set<HTMLElement>();

function scheduleFit(head: HTMLElement) {
  if (pendingFits.size === 0) queueMicrotask(fitPendingHeads);
  pendingFits.add(head);
}

// An overflowing head is cut after its last whole character: clip the partial glyph
// and slide the tail left over the slack. Neither changes layout, so the observed
// size stays the true available width.
function fitPendingHeads() {
  const heads = [...pendingFits].filter((head) => head.isConnected);
  pendingFits.clear();
  if (heads.length === 0) return;
  const tailCandidates: Array<{ head: HTMLElement; tail: HTMLElement; minTail: string }> = [];
  for (const head of heads) {
    const tail = head.nextElementSibling;
    if (tail instanceof HTMLElement && tail.dataset.fullTail !== undefined) {
      if (tail.textContent !== tail.dataset.fullTail) {
        tail.textContent = tail.dataset.fullTail;
      }
      const minTail = tail.dataset.minTail;
      if (minTail) {
        tailCandidates.push({ head, tail, minTail });
      }
    }
  }
  const fallbackToMin = tailCandidates.filter(({ head, tail }) => {
    const wrapper = head.parentElement;
    return wrapper !== null && wrapper.clientWidth > 0 && tail.scrollWidth > wrapper.clientWidth;
  });
  for (const { tail, minTail } of fallbackToMin) {
    tail.textContent = minTail;
  }
  const overflowing = heads.map(
    (head) => head.scrollWidth > head.clientWidth && head.firstChild instanceof Text,
  );
  heads.forEach((head, index) => head.toggleAttribute("data-overflow", overflowing[index]));
  const slacks = heads.map((head, index) => (overflowing[index] ? measureSlack(head) : 0));
  heads.forEach((head, index) => {
    const slack = slacks[index]!;
    head.style.clipPath = slack > 0 ? `inset(-0.25em ${slack}px -0.25em 0)` : "";
    const tail = head.nextElementSibling;
    if (tail instanceof HTMLElement) tail.style.translate = slack > 0 ? `-${slack}px 0` : "";
  });
}

function measureSlack(head: HTMLElement) {
  const text = head.firstChild as Text;
  const range = document.createRange();
  const left = head.getBoundingClientRect().left;
  const width = head.clientWidth;
  const widthTo = (end: number) => {
    range.setStart(text, 0);
    range.setEnd(text, end);
    return range.getBoundingClientRect().right - left;
  };
  let fits = 0;
  let over = text.length;
  while (over - fits > 1) {
    const mid = (fits + over) >> 1;
    if (widthTo(mid) <= width) fits = mid;
    else over = mid;
  }
  if (/[\uD800-\uDBFF]/.test(text.data[fits - 1] ?? "")) fits -= 1;
  return Math.max(0, width - widthTo(fits));
}

// The segments render pre so the space at the cut survives, so collapse here what CSS
// would have (not \s: em and no-break spaces are kept). Split first, so the tail length
// still counts the raw value.
function collapseSegments(split: { head: string; tail: string }) {
  const collapse = (text: string) => text.replace(/[ \t\n\r\f]+/g, " ");
  const head = collapse(split.head).replace(/^ /, "");
  const tail = collapse(split.tail).replace(/ $/, "");
  return { head, tail: head.endsWith(" ") ? tail.replace(/^ /, "") : tail };
}

export const splitForMiddleTruncate = splitSharedMiddleTruncate;
