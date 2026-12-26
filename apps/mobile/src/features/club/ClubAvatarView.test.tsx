import type { EnvironmentId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { harness, diskStore } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const store = new Map<string, string>();
  return {
    diskStore: store,
    harness: {
      avatarUri: "https://club.example/avatars/v1/clay/clay-04.svg" as string | null,
      fallbackAvatarUris: [] as string[],
      setAvatarUri(next: string | null) {
        this.avatarUri = next;
        for (const listener of listeners) listener();
      },
      setFallbackAvatarUris(next: string[]) {
        this.fallbackAvatarUris = next;
        for (const listener of listeners) listener();
      },
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      lastSvgOnError: null as (() => void) | null,
      svgRenderCount: 0,
      throwOnSvgRender: false,
    },
  };
});

vi.mock("expo-file-system", () => ({
  Paths: { cache: "/mock-cache" },
  Directory: class MockDirectory {
    readonly uri: string;
    constructor(base: string, name: string) {
      this.uri = `${base}/${name}`;
    }
    create() {}
  },
  File: class MockFile {
    readonly key: string;
    constructor(dir: { uri: string }, name: string) {
      this.key = `${dir.uri}/${name}`;
    }
    get exists() {
      return diskStore.has(this.key);
    }
    async text() {
      return diskStore.get(this.key) ?? "";
    }
    write(content: string) {
      diskStore.set(this.key, content);
    }
    delete() {
      diskStore.delete(this.key);
    }
  },
}));

vi.mock("react-native", () => ({
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    absoluteFill: {},
  },
}));

vi.mock("expo-image", () => ({
  Image: ({ source }: { source: { uri: string } }) => <img alt="" src={source.uri} />,
}));

vi.mock("react-native-svg", () => ({
  SvgXml: ({ xml, onError }: { xml: string; onError?: () => void }) => {
    harness.svgRenderCount += 1;
    harness.lastSvgOnError = onError ?? null;
    if (harness.throwOnSvgRender) {
      throw new SyntaxError('Expected transform functions but "t" found.');
    }
    return <span data-svg={xml} />;
  },
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span data-fallback>{children}</span>,
}));

vi.mock("./clubTheme", () => ({
  useClubMobileIsDark: () => false,
  useClubMobilePalette: () => ({
    canvas: "#FFFFFF",
    ink: "#111111",
  }),
}));

vi.mock("./clubAvatar", () => ({
  clubAvatarColor: () => "#E0E0E0",
  useClubAvatarUri: () => useSyncExternalStore(harness.subscribe, () => harness.avatarUri),
  useClubAvatarFallbackUris: () =>
    useSyncExternalStore(harness.subscribe, () => harness.fallbackAvatarUris),
}));

import {
  ClubAvatar,
  isBuiltinClubSvgAvatar,
  resetClubAvatarSvgCacheForTest,
} from "./ClubAvatarView";

async function flushMicrotasks() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

describe("ClubAvatarView", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    diskStore.clear();
    resetClubAvatarSvgCacheForTest();
    harness.setAvatarUri("https://club.example/avatars/v1/clay/clay-04.svg");
    harness.setFallbackAvatarUris([]);
    harness.lastSvgOnError = null;
    harness.svgRenderCount = 0;
    harness.throwOnSvgRender = false;
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it("restricts builtin SVG loading strictly to /avatars/v1/<category>/<name>.svg", () => {
    expect(isBuiltinClubSvgAvatar("/avatars/v1/clay/clay-04.svg")).toBe(true);
    expect(isBuiltinClubSvgAvatar("/api/hub/avatars/v1/clay/clay-04.svg")).toBe(true);
    expect(isBuiltinClubSvgAvatar("/avatars/v1/clay-04.svg?v=1")).toBe(true);
    expect(isBuiltinClubSvgAvatar("/avatars/v1/../secret.svg")).toBe(false);
    expect(isBuiltinClubSvgAvatar("/avatars/v1/clay/../clay/clay-04.svg")).toBe(false);
    expect(isBuiltinClubSvgAvatar("/avatars/v1/clay/.\t./clay/clay-04.svg")).toBe(false);
    expect(isBuiltinClubSvgAvatar("/avatars/v1/%2e%2e/secret.svg")).toBe(false);
    expect(isBuiltinClubSvgAvatar("https://evil.example/avatars/v1/clay/clay-04.svg")).toBe(false);
    expect(isBuiltinClubSvgAvatar("/avatars/v1/a/b/clay-04.svg")).toBe(false);
    expect(isBuiltinClubSvgAvatar("/avatars/v1/clay/clay-04.png")).toBe(false);
  });

  it("fetches builtin SVG on cold start, hits cache on remount, handles SvgXml error, and retries after disconnect/reconnect", async () => {
    const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => String(svgBody.length) },
      text: async () => svgBody,
    });
    vi.stubGlobal("fetch", fetchMock);

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ClubAvatar
          environmentId={"env-1" as EnvironmentId}
          avatarId="agent-1"
          avatarUrl="/avatars/v1/clay-04.svg"
          name="小P"
          size={32}
          testID="avatar"
        />,
      );
    });
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-svg]")).not.toBeNull();
    expect(container.querySelector("[data-fallback]")).toBeNull();

    // 命中缓存后不再重复 fetch，且 SvgXml onError 触发后立即回退首字并不被缓存盖回。
    await act(async () => {
      harness.lastSvgOnError?.();
    });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-svg]")).toBeNull();
    expect(container.querySelector("[data-fallback]")?.textContent).toBe("小");

    // 断连（avatarUri 变空）再重连同一 URI 时自动重新发起一次 fetch 并恢复渲染。
    await act(async () => {
      harness.setAvatarUri(null);
    });
    await flushMicrotasks();

    await act(async () => {
      harness.setAvatarUri("https://club.example/avatars/v1/clay/clay-04.svg");
    });
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-svg]")).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("rejects HTML fallback responses from Hub and recovers via the connected computer fallback URI", async () => {
    const htmlBody = "<!doctype html><html><body>SPA fallback</body></html>";
    const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="6"/></svg>';
    const fallbackUri = "https://club.example/api/hub/relay/node-1/avatars/v1/clay/clay-37.svg";
    harness.setAvatarUri("https://club.example/avatars/v1/clay/clay-37.svg");
    harness.setFallbackAvatarUris([fallbackUri]);

    const fetchMock = vi.fn().mockImplementation(async (uri: string) => {
      if (uri === fallbackUri) {
        return {
          ok: true,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === "content-type" ? "image/svg+xml" : String(svgBody.length),
          },
          text: async () => svgBody,
        };
      }
      return {
        ok: true,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "content-type"
              ? "text/html; charset=utf-8"
              : String(htmlBody.length),
        },
        text: async () => htmlBody,
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ClubAvatar
          environmentId={"env-1" as EnvironmentId}
          avatarId="agent-a"
          avatarUrl="/avatars/v1/clay/clay-37.svg"
          name="A酱"
          size={46}
          testID="avatar-fallback"
        />,
      );
    });
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://club.example/avatars/v1/clay/clay-37.svg",
    );
    expect(fetchMock).toHaveBeenNthCalledWith(2, fallbackUri);
    expect(container.querySelector("[data-svg]")).not.toBeNull();
    expect(container.querySelector("[data-fallback]")).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("persists fetched builtin SVG to disk cache for cold restarts and evicts corrupted disk entries", async () => {
    const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "content-type" ? "image/svg+xml" : String(svgBody.length),
      },
      text: async () => svgBody,
    });
    vi.stubGlobal("fetch", fetchMock);
    harness.setAvatarUri("https://club.example/avatars/v1/clay/clay-37.svg");

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ClubAvatar
          environmentId={"env-1" as EnvironmentId}
          avatarId="agent-a"
          avatarUrl="/avatars/v1/clay/clay-37.svg"
          name="A酱"
          size={46}
        />,
      );
    });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(diskStore.get("/mock-cache/club-avatars-v1/clay__clay-37.svg")).toBe(svgBody);

    // 模拟 App 冷重启：清空内存缓存后，二次渲染直接命中硬盘缓存、不再请求网络。
    await act(async () => {
      root.unmount();
    });
    resetClubAvatarSvgCacheForTest();
    const secondRoot = createRoot(container);
    await act(async () => {
      secondRoot.render(
        <ClubAvatar
          environmentId={"env-1" as EnvironmentId}
          avatarId="agent-a"
          avatarUrl="/avatars/v1/clay/clay-37.svg"
          name="A酱"
          size={46}
        />,
      );
    });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-svg]")).not.toBeNull();

    // 磁盘缓存损坏（例如旧版本写入 HTML）时自动清理并回拉网络。
    await act(async () => {
      secondRoot.unmount();
    });
    resetClubAvatarSvgCacheForTest();
    diskStore.set("/mock-cache/club-avatars-v1/clay__clay-37.svg", "<html>corrupted</html>");
    const thirdRoot = createRoot(container);
    await act(async () => {
      thirdRoot.render(
        <ClubAvatar
          environmentId={"env-1" as EnvironmentId}
          avatarId="agent-a"
          avatarUrl="/avatars/v1/clay/clay-37.svg"
          name="A酱"
          size={46}
        />,
      );
    });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(diskStore.get("/mock-cache/club-avatars-v1/clay__clay-37.svg")).toBe(svgBody);

    await act(async () => {
      thirdRoot.unmount();
    });
  });

  it("isolates SvgXml render-time throws and falls back to the initial without crashing parent", async () => {
    const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => String(svgBody.length) },
      text: async () => svgBody,
    });
    vi.stubGlobal("fetch", fetchMock);
    harness.throwOnSvgRender = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <div data-host="alive">
            <ClubAvatar
              environmentId={"env-1" as EnvironmentId}
              avatarId="agent-crash"
              avatarUrl="/avatars/v1/clay/clay-04.svg"
              name="小P"
              size={32}
            />
          </div>,
        );
      });
      await flushMicrotasks();

      expect(container.querySelector('[data-host="alive"]')).not.toBeNull();
      expect(container.querySelector("[data-svg]")).toBeNull();
      expect(container.querySelector("[data-fallback]")?.textContent).toBe("小");
    } finally {
      consoleError.mockRestore();
      await act(async () => {
        root.unmount();
      });
    }
  });
});
