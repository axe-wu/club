import DOMPurify from "dompurify";
import { useGT } from "gt-react";
import { CodeIcon, EyeIcon } from "lucide-react";
import { use, useState, type ReactNode } from "react";

import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { findRevealRef, MarkdownFindContext } from "./markdownFindContext";

let purifier: ReturnType<typeof DOMPurify> | null = null;
let expandedSvgUrl: string | null = null;

function sanitizeSvgFragment(svg: string): DocumentFragment {
  purifier ??= DOMPurify(window);
  return purifier.sanitize(svg, {
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "image", "foreignObject", "script", "style"],
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_DOM_FRAGMENT: true,
  });
}

function svgExpandUrl(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const computed = getComputedStyle(svg);
  if (!clone.style.color && computed.color) {
    clone.style.color = computed.color;
  }
  if (!clone.getAttribute("width") && !clone.getAttribute("height")) {
    clone.setAttribute("width", "256");
    clone.setAttribute("height", "256");
  }
  if (expandedSvgUrl) URL.revokeObjectURL(expandedSvgUrl);
  expandedSvgUrl = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml" }),
  );
  return expandedSvgUrl;
}

function SvgPreviewCanvas({
  svgSource,
  onExpand,
}: {
  svgSource: string;
  onExpand: (imageUrl: string) => void;
}) {
  const [renderedSvg, setRenderedSvg] = useState<SVGSVGElement | null>(null);

  const mountSvg = (container: HTMLSpanElement | null) => {
    if (!container) return;
    container.replaceChildren();
    const fragment = sanitizeSvgFragment(svgSource);
    const svg = fragment.querySelector("svg");
    if (!svg) {
      setRenderedSvg(null);
      return;
    }
    if (!svg.getAttribute("width") && !svg.getAttribute("height")) {
      const viewBox = svg
        .getAttribute("viewBox")
        ?.trim()
        .split(/[\s,]+/)
        .map(Number);
      const vbWidth = viewBox && viewBox.length === 4 ? viewBox[2] : undefined;
      const vbHeight = viewBox && viewBox.length === 4 ? viewBox[3] : undefined;
      if (vbWidth && vbHeight && vbWidth <= 64 && vbHeight <= 64) {
        svg.setAttribute("width", String(Math.max(48, Math.round(vbWidth * 2))));
        svg.setAttribute("height", String(Math.max(48, Math.round(vbHeight * 2))));
      }
    }
    svg.style.maxWidth = "100%";
    svg.style.maxHeight = "240px";
    svg.style.height = "auto";
    container.append(svg);
    setRenderedSvg(svg);
    return () => {
      container.replaceChildren();
    };
  };

  return (
    <div className="flex items-center justify-center p-4 text-foreground">
      <button
        type="button"
        className="inline-flex cursor-zoom-in items-center justify-center rounded-md border border-border/50 bg-background/60 p-3 transition-colors hover:bg-muted/40"
        onClick={() => {
          if (renderedSvg) onExpand(svgExpandUrl(renderedSvg));
        }}
      >
        <span ref={mountSvg} className="inline-flex items-center justify-center" />
      </button>
    </div>
  );
}

export function MarkdownSvgCodeBlock({
  code,
  svgSource,
  language,
  fenceTitle,
  theme,
  isStreaming,
  onExpand,
  children,
}: {
  code: string;
  svgSource: string;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  isStreaming: boolean;
  onExpand: (imageUrl: string) => void;
  children: ReactNode;
}) {
  const gt = useGT();
  const [showCode, setShowCode] = useState(false);
  const searching = use(MarkdownFindContext);
  const revealSource = () => setShowCode(true);
  const sourceRevealRef = findRevealRef(revealSource);
  const showPreview = !showCode && !isStreaming;
  const toggleLabel = showCode ? gt("Show diagram") : gt("Show code");

  return (
    <MarkdownCodeBlock
      code={code}
      language={language || "svg"}
      fenceTitle={fenceTitle}
      theme={theme}
      isStreaming={isStreaming}
      canWrap={!showPreview}
      diagram={showPreview}
      viewToggle={
        isStreaming ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  onClick={() => setShowCode((value) => !value)}
                  aria-label={toggleLabel}
                />
              }
            >
              {showCode ? <EyeIcon className="size-3" /> : <CodeIcon className="size-3" />}
            </TooltipTrigger>
            <TooltipPopup side="top">{toggleLabel}</TooltipPopup>
          </Tooltip>
        )
      }
    >
      {showPreview ? (
        <RenderErrorBoundary resetKeys={[svgSource, theme]} fallback={children}>
          <SvgPreviewCanvas key={svgSource} svgSource={svgSource} onExpand={onExpand} />
          {searching ? (
            <pre ref={sourceRevealRef} hidden aria-hidden>
              {code}
            </pre>
          ) : null}
        </RenderErrorBoundary>
      ) : (
        children
      )}
    </MarkdownCodeBlock>
  );
}
