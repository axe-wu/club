import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

type WebViewProps = {
  source?: { uri?: string };
  scrollEnabled?: boolean;
  nestedScrollEnabled?: boolean;
  injectedJavaScript?: string;
  onShouldStartLoadWithRequest?: (request: { url: string; isTopFrame?: boolean }) => boolean;
  onLoadEnd?: () => void;
  onError?: () => void;
  onHttpError?: () => void;
  onMessage?: (event: { nativeEvent: { data: string } }) => void;
};

const harness = vi.hoisted(() => {
  let latestWebViewProps: WebViewProps | null = null;
  return {
    get webViewProps() {
      return latestWebViewProps;
    },
    recordWebViewProps(props: WebViewProps) {
      latestWebViewProps = props;
    },
    resetWebViewProps() {
      latestWebViewProps = null;
    },
    navigate: vi.fn(),
    refresh: vi.fn<() => Promise<string | null>>(),
    assetState: { _tag: "Loading" } as
      | { _tag: "Loading" }
      | { _tag: "Failure" }
      | { _tag: "Success"; url: string; expiresAt: number },
    injectJavaScript: vi.fn(),
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children, style }: { children?: ReactNode; style?: unknown }) => (
    <div data-style={JSON.stringify(style)}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  Modal: ({ children, visible }: { children?: ReactNode; visible?: boolean }) =>
    visible ? <div data-modal="">{children}</div> : null,
  StatusBar: () => null,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

vi.mock("react-native-webview", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    WebView: forwardRef((props: WebViewProps, ref) => {
      harness.recordWebViewProps(props);
      useImperativeHandle(ref, () => ({ injectJavaScript: harness.injectJavaScript }), []);
      return <div data-testid="webview" data-uri={props.source?.uri ?? ""} />;
    }),
  };
});

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: harness.navigate }),
}));

vi.mock("gt-react-native", () => ({
  T: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useGT: () => (template: string, vars?: Record<string, string>) =>
    vars ? template.replace(/\{(\w+)\}/g, (_match, key: string) => vars[key] ?? "") : template,
}));

vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <div data-testid="spinner" />,
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: vi.fn(),
}));

vi.mock("../../lib/webViewDecelerationRate", () => ({
  webViewDecelerationRate: "normal",
}));

vi.mock("../../state/assets", () => ({
  useAssetUrlState: () => harness.assetState,
  useRefreshAssetUrl: () => harness.refresh,
}));

vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeId: "t3-code",
    themeAppearance: "light",
    themeVariables: {
      "--color-screen": "#ffffff",
      "--color-thread-canvas": "#ffffff",
    },
    systemColorsActive: false,
  }),
}));

vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({
    title,
    actionLabel,
    onAction,
  }: {
    title: string;
    actionLabel?: string;
    onAction?: () => void;
  }) => (
    <div data-testid="empty-state">
      <span>{title}</span>
      {actionLabel ? (
        <button type="button" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
    </div>
  ),
}));

vi.mock("../files/AudioFilePreview", () => ({ AudioFilePreview: () => null }));
vi.mock("../files/DelimitedFilePreview", () => ({ DelimitedFilePreview: () => null }));
vi.mock("../files/FileMarkdownPreview", () => ({ FileMarkdownPreview: () => null }));
vi.mock("../files/FilePreviewFeedback", () => ({
  FilePreviewLoading: () => null,
  FilePreviewNotice: () => null,
}));
vi.mock("../files/SourceFileSurface", () => ({ SourceFileSurface: () => null }));
vi.mock("../files/WorkspaceFileWebPreview", () => ({ WorkspaceFileWebPreview: () => null }));

import { AttachmentDocumentBody } from "../files/AttachmentDocumentBody";
import { ThreadHtmlRender } from "./HtmlRenderWebView";

describe("ThreadHtmlRender", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    harness.resetWebViewProps();
    harness.navigate.mockReset();
    harness.refresh.mockReset();
    harness.injectJavaScript.mockReset();
    harness.assetState = {
      _tag: "Success",
      url: "https://staging.example.test/club/api/hub/relay/node-1/api/assets/tok/Demo.html",
      expiresAt: 1_800_000_000_000,
    };
  });

  it("通过 Hub 中继 URL 加载 html_render、响应溢出滚动并支持展开全屏", () => {
    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => {
      root.render(
        <ThreadHtmlRender
          environmentId={"env-1" as EnvironmentId}
          threadId={"thread-1" as ThreadId}
          render={{
            attachmentId: "att-1",
            title: "Demo",
            height: 1500,
            heights: [
              [375, 2095],
              [728, 1467],
            ],
          }}
          frameWidth={358}
          iconColor="#333333"
        />,
      );
    });

    const props = harness.webViewProps!;
    expect(props.source?.uri).toContain(
      "https://staging.example.test/club/api/hub/relay/node-1/api/assets/tok/Demo.html#t3-theme=",
    );
    expect(
      props.onShouldStartLoadWithRequest?.({
        url: props.source!.uri!,
        isTopFrame: true,
      }),
    ).toBe(true);
    expect(
      props.onShouldStartLoadWithRequest?.({
        url: "https://evil.example/redirect",
        isTopFrame: true,
      }),
    ).toBe(false);
    expect(props.scrollEnabled).toBe(false);

    act(() => {
      props.onLoadEnd?.();
      props.onMessage?.({
        nativeEvent: {
          data: JSON.stringify({
            type: "t3-html-render-fit",
            scale: 1,
            height: 0,
            x: false,
            y: true,
          }),
        },
      });
    });

    expect(harness.webViewProps?.scrollEnabled).toBe(true);
    expect(harness.webViewProps?.nestedScrollEnabled).toBe(true);

    const expandButton = container.querySelector('button[aria-label="Open Demo"]');
    expect(expandButton).not.toBeNull();
    act(() => {
      expandButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(harness.navigate).toHaveBeenCalledWith("ThreadAttachment", {
      environmentId: "env-1",
      threadId: "thread-1",
      attachmentId: "att-1",
      name: "Demo.html",
      mimeType: "text/html",
      sizeBytes: "0",
      htmlRender: "1",
    });

    // A wide page can still scroll horizontally at the minimum scale.
    act(() => {
      harness.webViewProps!.onMessage?.({
        nativeEvent: {
          data: JSON.stringify({
            type: "t3-html-render-fit",
            scale: 0.25,
            height: 420,
            x: true,
            y: false,
          }),
        },
      });
    });
    expect(harness.webViewProps?.scrollEnabled).toBe(true);
    expect(harness.webViewProps?.nestedScrollEnabled).toBe(false);

    const landscapeButton = container.querySelector('button[aria-label="View Demo in landscape"]');
    expect(landscapeButton).not.toBeNull();
    act(() => {
      landscapeButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(harness.navigate).toHaveBeenLastCalledWith("ThreadAttachment", {
      environmentId: "env-1",
      threadId: "thread-1",
      attachmentId: "att-1",
      name: "Demo.html",
      mimeType: "text/html",
      sizeBytes: "0",
      htmlRender: "1",
      landscape: "1",
    });

    act(() => root.unmount());
  });

  it("全屏展开 html_render 加载失败时展示重试态而非空白页", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const retry = vi.fn();
    const relayUri =
      "https://staging.example.test/club/api/hub/relay/node-1/api/assets/tok/Demo.html";

    act(() => {
      root.render(
        <AttachmentDocumentBody
          document={{
            kind: "html",
            activeMode: "html",
            uri: relayUri,
            content: null,
            table: null,
            error: null,
            needsText: false,
            retry,
            revision: 0,
          }}
          name="Demo.html"
          environmentId={"env-1" as EnvironmentId}
          htmlRender
          nativeViewer={null}
          nativeError={null}
          onOpenNative={() => {}}
        />,
      );
    });

    expect(harness.webViewProps?.source?.uri).toContain(`${relayUri}#t3-theme=`);
    act(() => {
      harness.webViewProps?.onHttpError?.();
    });

    expect(container.textContent).toContain("File unavailable");
    const retryButton = container.querySelector("button");
    expect(retryButton?.textContent).toBe("Try again");
    act(() => {
      retryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(retry).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });
});
