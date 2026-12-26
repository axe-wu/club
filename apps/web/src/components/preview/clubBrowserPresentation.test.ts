import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  PreviewTabId,
  ThreadId,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isClubBrowserExpandedForThread,
  isClubDeviceExpandedForThread,
  nextClubBrowserTabIdAfterClose,
  shouldDismissExpandedClubBrowser,
} from "./clubBrowserPresentation";

const threadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
const threadKey = scopedThreadKey(threadRef);

function makeSession(
  tabId: string,
  navStatus: PreviewSessionSnapshot["navStatus"] = {
    _tag: "Success",
    url: "https://example.com/app",
    title: "Example App",
  },
): PreviewSessionSnapshot {
  return {
    threadId: threadRef.threadId,
    tabId: PreviewTabId.make(tabId),
    navStatus,
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-12-02T00:00:00.000Z",
  };
}

describe("clubBrowserPresentation", () => {
  it("treats an expanded browser as inactive once its tab closes", () => {
    const tab1 = makeSession("tab-1");
    const tab2 = makeSession("tab-2");
    expect(
      isClubBrowserExpandedForThread({
        expandedPreview: { kind: "browser", threadRef, tabId: "tab-1" },
        threadKey,
        sessions: { "tab-1": tab1, "tab-2": tab2 },
      }),
    ).toBe(true);

    expect(
      isClubBrowserExpandedForThread({
        expandedPreview: { kind: "browser", threadRef, tabId: "tab-1" },
        threadKey,
        sessions: { "tab-2": tab2 },
      }),
    ).toBe(false);
  });

  it("tracks an expanded device only while its backing thread session is live", () => {
    const expandedDevice = {
      kind: "device" as const,
      threadRef,
      hostId: "local",
      deviceId: "sim-1",
      platform: "ios" as const,
      name: "iPhone 16 Pro",
    };
    expect(
      isClubDeviceExpandedForThread({
        expandedPreview: expandedDevice,
        threadKey,
        deviceSessions: [{ threadId: threadRef.threadId, hostId: "local", deviceId: "sim-1" }],
      }),
    ).toBe(true);
    expect(
      isClubDeviceExpandedForThread({
        expandedPreview: expandedDevice,
        threadKey,
        deviceSessions: [],
      }),
    ).toBe(false);
  });

  it("only dismisses a missing tab after loading and outside its manual close", () => {
    expect(
      shouldDismissExpandedClubBrowser({
        listLoaded: false,
        closing: false,
        sessions: {},
        tabId: "tab-1",
      }),
    ).toBe(false);

    expect(
      shouldDismissExpandedClubBrowser({
        listLoaded: true,
        closing: false,
        sessions: {},
        tabId: "tab-1",
      }),
    ).toBe(true);
    expect(
      shouldDismissExpandedClubBrowser({
        listLoaded: true,
        closing: true,
        sessions: {},
        tabId: "tab-1",
      }),
    ).toBe(false);
  });

  it("picks an adjacent tab when closing one of multiple open tabs", () => {
    const sessions = [makeSession("tab-1"), makeSession("tab-2"), makeSession("tab-3")];
    expect(nextClubBrowserTabIdAfterClose(sessions, "tab-1")).toBe("tab-2");
    expect(nextClubBrowserTabIdAfterClose(sessions, "tab-2")).toBe("tab-3");
    expect(nextClubBrowserTabIdAfterClose(sessions, "tab-3")).toBe("tab-2");
    expect(nextClubBrowserTabIdAfterClose([makeSession("tab-1")], "tab-1")).toBeNull();
  });
});
