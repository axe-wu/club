import type { Notification, NotificationResponse } from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { shouldHandleAppLink } from "../../lib/appLinking";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  extractAgentNotificationDeepLink,
  notificationDeepLinkToLinkingUrl,
  routeAgentNotificationResponseOnce,
  stripNotificationDeepLinkQuery,
  threadDeepLinkOnScreen,
} from "./notificationPayload";

function responseWithData(data: Record<string, unknown>, identifier = "notification-1") {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data,
        },
      },
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("consumeLastAgentNotificationResponse", () => {
  it("reports routing failures before clearing the response", async () => {
    const cause = new Error("notification routing unavailable");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({}, "notification-route") as NotificationResponse;
    const clearLastResponse = vi.fn(() => Promise.resolve());

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse,
      handleResponse: () => {
        throw cause;
      },
    });

    expect(clearLastResponse).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        _tag: "NotificationNavigationError",
        operation: "route",
        notificationId: "notification-route",
      }),
    );
  });
});

describe("extractAgentNotificationDeepLink", () => {
  it("uses explicit deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/threads/env/thread",
          environmentId: "ignored",
          threadId: "ignored",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("falls back to the thread route from environment and thread ids", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          environmentId: "env 1",
          threadId: "thread/2",
        }),
      ),
    ).toBe("/threads/env%201/thread%2F2");
  });

  it("falls back to ids when explicit deep link is not an agent thread route", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/",
          environmentId: "env",
          threadId: "thread",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("ignores malformed or external links", () => {
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "https://example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/settings" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "//example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/threads/env/thread?x=1" })),
    ).toBeNull();
    expect(extractAgentNotificationDeepLink({})).toBeNull();
  });

  it("matches the on-screen route even though navigation leaves `:` unencoded", () => {
    const pushed = extractAgentNotificationDeepLink(
      responseWithData({ environmentId: "env-1", threadId: "club-hub:room-1:agent" }),
    );
    expect(pushed).toBe("/threads/env-1/club-hub%3Aroom-1%3Aagent");
    expect(threadDeepLinkOnScreen("/threads/env-1/club-hub:room-1:agent")).toBe(pushed);
    expect(threadDeepLinkOnScreen("/club/rooms/room@1")).toBe(
      extractAgentNotificationDeepLink(responseWithData({ roomId: "room@1" })),
    );
    expect(threadDeepLinkOnScreen("/threads/env-1/other-thread")).not.toBe(pushed);
  });

  it("preserves optional focusSeq on Club room links while keeping foreground screen match clean", () => {
    const withSeq = extractAgentNotificationDeepLink(
      responseWithData({ roomId: "room@1", messageSeq: 42 }),
    );
    expect(withSeq).toBe("/club/rooms/room%401?focusSeq=42");
    expect(stripNotificationDeepLinkQuery(withSeq!)).toBe("/club/rooms/room%401");
    expect(threadDeepLinkOnScreen("/club/rooms/room@1")).toBe(
      stripNotificationDeepLinkQuery(withSeq!),
    );
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({ deepLink: "/club/rooms/room-1?focusSeq=9" }),
      ),
    ).toBe("/club/rooms/room-1?focusSeq=9");
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({ deepLink: "/club/rooms/room-1?foo=bar" }),
      ),
    ).toBeNull();
  });

  it("reads direct iOS APNs payloads from request.trigger.payload when content.data is null", () => {
    const apnsResponse = {
      notification: {
        request: {
          identifier: "apns-1",
          content: {
            title: "A酱",
            body: "修好了",
            data: null,
          },
          trigger: {
            type: "push",
            payload: {
              aps: { alert: { title: "A酱", body: "修好了" } },
              deepLink: "/club/rooms/room%2F1?focusSeq=7",
              roomId: "room/1",
              focusSeq: 7,
            },
          },
        },
      },
    };
    expect(extractAgentNotificationDeepLink(apnsResponse)).toBe("/club/rooms/room%2F1?focusSeq=7");
    expect(
      foregroundNotificationBehavior(
        apnsResponse.notification as unknown as Notification,
        "/club/rooms/room%2F1",
      ).shouldShowBanner,
    ).toBe(false);
    expect(
      foregroundNotificationBehavior(
        apnsResponse.notification as unknown as Notification,
        "/club/rooms/other",
      ).shouldShowBanner,
    ).toBe(true);
  });

  it("prefixes cold-start notification deep links with the app URL scheme for React Navigation", () => {
    const roomUrl = notificationDeepLinkToLinkingUrl("/club/rooms/r1?focusSeq=9", "club:///");
    expect(roomUrl).toBe("club:///club/rooms/r1?focusSeq=9");
    expect(shouldHandleAppLink(roomUrl)).toBe(true);

    const threadUrl = notificationDeepLinkToLinkingUrl("/threads/env-1/t%3A1", "club://");
    expect(threadUrl).toBe("club://threads/env-1/t%3A1");
    expect(shouldHandleAppLink(threadUrl)).toBe(true);
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it("retries a failed initial response and deduplicates it after navigation succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({ deepLink: "/threads/env/thread" }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn().mockImplementationOnce(() => {
      throw new Error("navigation not ready");
    });
    const clearLastResponse = vi.fn(() => Promise.resolve());
    const consume = () =>
      consumeLastAgentNotificationResponse({
        getLastResponse: () => Promise.resolve(response),
        clearLastResponse,
        handleResponse: (response) =>
          routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
      });

    await consume();
    expect(handledResponseIds.size).toBe(0);
    expect(clearLastResponse).not.toHaveBeenCalled();

    await consume();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith("/threads/env/thread");
    expect(clearLastResponse).toHaveBeenCalledOnce();

    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("discards malformed destination ids without leaving the response pending", async () => {
    const response = responseWithData({
      environmentId: "env",
      threadId: "\ud800",
    }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn();
    const clearLastResponse = vi.fn(() => Promise.resolve());

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse,
      handleResponse: (response) =>
        routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
    });

    expect(navigate).not.toHaveBeenCalled();
    expect(clearLastResponse).toHaveBeenCalledOnce();
    expect(handledResponseIds.has("notification-1")).toBe(true);
  });

  it("does not navigate twice when the initial and listener responses refer to one notification", () => {
    const handledResponseIds = new Set<string>();
    const navigations: Array<string> = [];
    const response = responseWithData({
      environmentId: "env",
      threadId: "thread",
    });

    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate: (deepLink) => navigations.push(deepLink),
    });
    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate: (deepLink) => navigations.push(deepLink),
    });

    expect(navigations).toEqual(["/threads/env/thread"]);
  });
});
