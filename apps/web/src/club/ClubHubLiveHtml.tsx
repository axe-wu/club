import type { ClubHubLiveHtmlRender } from "@t3tools/client-runtime/club-hub-attachments";
import { HTML_RENDER_MIN_HEIGHT } from "@t3tools/shared/htmlRender";
import { T } from "gt-react";
import { useEffect, useRef, useState } from "react";

import type { ExpandedImagePreview } from "../components/chat/ExpandedImagePreview";
import { HtmlRenderDocument } from "../components/files/BrowserDocumentFrame";
import { ClubRoomMessageAttachments } from "./ClubRoomAttachments";

// A page that never reports its height within this window is taken as unreachable.
const LIVE_HTML_LOAD_TIMEOUT_MS = 8_000;
const LIVE_HTML_INITIAL_HEIGHT = 360;
const LIVE_HTML_MAX_HEIGHT = 720;
// Pages start loading a little before they scroll into view, so history never loads them all at once.
const LIVE_HTML_PRELOAD_MARGIN = "200px 0px";

/**
 * An Agent's html_render page in a Hub reply, opened live from the Owner's computer through the
 * Hub relay so every reader can click and scroll it. Shows the uploaded screenshot until the page
 * nears the viewport, and falls back to it when the computer is offline or the page does not load.
 */
export function ClubHubLiveHtml(props: {
  readonly roomId: string;
  readonly render: ClubHubLiveHtmlRender;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const [status, setStatus] = useState<"idle" | "loading" | "live" | "failed">(() =>
    typeof IntersectionObserver === "undefined" ? "loading" : "idle",
  );
  const [height, setHeight] = useState(LIVE_HTML_INITIAL_HEIGHT);
  const placeholder = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts loading the page only once it nears the viewport
  useEffect(() => {
    const element = placeholder.current;
    if (status !== "idle" || !element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setStatus("loading");
      },
      { rootMargin: LIVE_HTML_PRELOAD_MARGIN },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [status]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives up on a page that never reports its height and shows the screenshot instead
  useEffect(() => {
    if (status !== "loading") return;
    const timer = setTimeout(
      () => setStatus((current) => (current === "loading" ? "failed" : current)),
      LIVE_HTML_LOAD_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [status]);

  if (status === "idle" || status === "failed") {
    const screenshot = props.render.screenshot ? (
      <ClubRoomMessageAttachments
        roomId={props.roomId}
        attachments={[props.render.screenshot]}
        hasText
        onExpandImage={props.onExpandImage}
      />
    ) : null;
    if (status === "failed") {
      return (
        screenshot ?? (
          <p className="text-xs text-muted-foreground">
            <T>Page unavailable</T>
          </p>
        )
      );
    }
    return (
      <div ref={placeholder} data-club-hub-live-html-idle="">
        {screenshot ?? (
          <div
            className="w-full max-w-2xl rounded-xl border border-border/70 bg-background"
            style={{ height: LIVE_HTML_INITIAL_HEIGHT }}
          />
        )}
      </div>
    );
  }
  return (
    <div
      data-club-hub-live-html=""
      className="w-full max-w-2xl overflow-hidden rounded-xl border border-border/70 bg-background"
      style={{ height }}
    >
      <HtmlRenderDocument
        src={props.render.url}
        title={props.render.title}
        className="block size-full"
        containScroll
        onContentHeight={(next) => {
          setStatus("live");
          setHeight(Math.min(LIVE_HTML_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, next)));
        }}
      />
    </div>
  );
}
