import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Image: {
    resolveAssetSource: (source: { uri?: string } | number) =>
      typeof source === "object" && source && "uri" in source
        ? { uri: source.uri }
        : { uri: `asset://${String(source)}` },
  },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));

vi.mock("../lib/contextChipIcons.generated", () => ({
  CONTEXT_CHIP_ICON_SOURCES: {
    bot: { uri: "asset://bot.png" },
    "circle-dashed": { uri: "asset://circle-dashed.png" },
    film: { uri: "asset://film.png" },
    "git-merge": { uri: "asset://git-merge.png" },
    "git-pull-request-arrow": { uri: "asset://git-pull-request-arrow.png" },
    "git-pull-request-closed": { uri: "asset://git-pull-request-closed.png" },
    "git-pull-request-draft": { uri: "asset://git-pull-request-draft.png" },
    image: { uri: "asset://image.png" },
    "list-checks": { uri: "asset://list-checks.png" },
    "message-circle": { uri: "asset://message-circle.png" },
    "messages-square": { uri: "asset://messages-square.png" },
    "mouse-pointer-click": { uri: "asset://mouse-pointer-click.png" },
    server: { uri: "asset://server.png" },
    skill: { uri: "asset://skill.png" },
    terminal: { uri: "asset://terminal.png" },
  },
  PROVIDER_CHIP_ICONS: {},
}));

vi.mock("../lib/markdownFileIcons", () => ({
  markdownFileIconSource: (name: string) => ({ uri: `asset://file-${name}.png` }),
  markdownIconAssetUri: (source: { uri?: string }) => source?.uri ?? null,
}));

vi.mock("../lib/markdownLinkIcons", () => ({
  markdownLinkIcon: () => null,
}));

vi.mock("../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({
    "--color-screen": "#ffffff",
    "--color-user-bubble": "#f0f0f0",
    "--color-user-bubble-foreground": "#111111",
    "--color-thread-canvas": "#ffffff",
    "--color-md-body": "#111111",
    "--color-composer-surface": "#ffffff",
    "--color-foreground": "#111111",
  }),
}));

import { enrichedLinkVariantPattern } from "../lib/enrichedLinkPresentation";
import type { NativeMarkdownTextStyle } from "./SelectableMarkdownText.types";
import {
  enrichedThreadLinkCustomization,
  useEnrichedLinkVariants,
  withThreadLinkCustomization,
} from "./useEnrichedLinkVariants";

const TEXT_STYLE: NativeMarkdownTextStyle = {
  color: "#111111",
  strongColor: "#000000",
  mutedColor: "#666666",
  linkColor: "#0066cc",
  inlineCodeColor: "#111111",
  codeColor: "#111111",
  codeBackgroundColor: "#f4f4f4",
  codeBlockBackgroundColor: "#f4f4f4",
  fileTextColor: "#0096af",
  quoteMarkerColor: "#cccccc",
  dividerColor: "#dddddd",
  fontSize: 15,
  lineHeight: 22,
  fontFamily: "DMSans-Regular",
  headingFontFamily: "DMSans-Bold",
  boldFontFamily: "DMSans-Bold",
};

describe("useEnrichedLinkVariants", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("renders inline t3-thread links as wrappable styled text (no single-line pill truncation) while keeping file links as pills", async () => {
    const threadUrl = "t3-thread://v2/env-local/thread:mcp:task-6";
    const fileUrl = "src/features/threads/ThreadFeed.tsx";
    let captured: ReturnType<typeof useEnrichedLinkVariants> | null = null;

    function Probe() {
      captured = useEnrichedLinkVariants(
        [threadUrl, fileUrl],
        {
          markdown: "",
          textStyle: TEXT_STYLE,
          linkCustomization: (href) =>
            withThreadLinkCustomization(enrichedThreadLinkCustomization(href), {
              isTask: href === threadUrl,
              iconUri: "file:///project-oc.png",
              wrapsInline: href === threadUrl,
            }),
        },
        new Set(),
      );
      return null;
    }

    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });

    expect(captured).not.toBeNull();
    const threadVariant = captured!.linkVariants?.[enrichedLinkVariantPattern(threadUrl)];
    const fileVariant = captured!.linkVariants?.[enrichedLinkVariantPattern(fileUrl)];
    expect(threadVariant).toBeDefined();
    expect(threadVariant?.pill).toBeUndefined();
    expect(threadVariant?.underline).toBe(false);
    expect(captured!.linkPillContent[threadUrl]).toBeUndefined();

    expect(fileVariant?.pill).toBeDefined();
    expect(captured!.linkPillContent[fileUrl]).toBeDefined();

    await act(async () => {
      root.unmount();
    });
  });

  it("replaces project icons with the task list-checks icon when the linked thread is a task", () => {
    const threadUrl = "t3-thread://v2/env-local/thread:mcp:task-6";
    const taskCustom = withThreadLinkCustomization(enrichedThreadLinkCustomization(threadUrl), {
      iconUri: "file:///project-oc.png",
      isTask: true,
    });
    expect(taskCustom?.icon).toEqual({ uri: "asset://list-checks.png" });
    expect(taskCustom?.chip?.tintsIcon).toBe(true);

    const normalCustom = withThreadLinkCustomization(enrichedThreadLinkCustomization(threadUrl), {
      iconUri: "file:///project-oc.png",
      isTask: false,
    });
    expect(normalCustom?.icon).toEqual({ uri: "file:///project-oc.png" });
    expect(normalCustom?.chip?.tintsIcon).toBe(false);
  });

  it("middle-truncates long file link labels while preserving suffix and variant", async () => {
    const fileUrl = "assets/design-system-tokens-enterprise-production-v2.3-light.css";

    function Probe() {
      const variants = useEnrichedLinkVariants(
        [fileUrl],
        { markdown: "", textStyle: TEXT_STYLE },
        new Set(),
      );
      return <div data-label={variants.linkPillContent[fileUrl]?.label ?? ""} />;
    }

    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });

    const label = container.querySelector("[data-label]")?.getAttribute("data-label") ?? "";
    expect(label).toContain("…");
    expect(label.endsWith(".css")).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});
