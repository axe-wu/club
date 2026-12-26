import { describe, expect, it } from "vite-plus/test";

import type { NavigationState } from "@react-navigation/native";
import {
  buildAppLinkingPrefixes,
  DEFAULT_APP_LINK_PREFIX,
  findLinkedRoute,
  findStackRoute,
  resolveAppLinkBaseUrl,
  restoreDraftLinkState,
  shouldHandleAppLink,
  updateLinkedRoute,
} from "./appLinking";

describe("app linking base URL and prefixes", () => {
  it("uses Linking.createURL('/') when available and preserves explicit prefixes", () => {
    expect(resolveAppLinkBaseUrl(() => "club:///")).toBe("club:///");
    expect(
      buildAppLinkingPrefixes(() => "exp://192.168.1.2:8081/--/", "https://club.example.test"),
    ).toEqual([
      "exp://192.168.1.2:8081/--/",
      DEFAULT_APP_LINK_PREFIX,
      "club-dev://",
      "club-preview://",
      "https://club.example.test",
    ]);
  });

  it("falls back to club:// without throwing when Expo scheme is missing", () => {
    const throwNoScheme = () => {
      throw new Error(
        "Cannot make a deep link into a standalone app with no custom scheme defined",
      );
    };
    expect(resolveAppLinkBaseUrl(throwNoScheme)).toBe(DEFAULT_APP_LINK_PREFIX);
    expect(resolveAppLinkBaseUrl(() => "   ")).toBe(DEFAULT_APP_LINK_PREFIX);
    expect(buildAppLinkingPrefixes(throwNoScheme, "https://club.example.test")).toEqual([
      DEFAULT_APP_LINK_PREFIX,
      "club-dev://",
      "club-preview://",
      "https://club.example.test",
    ]);
  });
});

describe("shouldHandleAppLink", () => {
  it.each([
    "club://",
    "club:///",
    "club-dev://",
    "club-preview://",
    "t3code://",
    "t3code:///",
    "t3code-dev://",
    "t3code-preview://",
  ])("ignores scheme-only URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(false);
  });

  it.each([
    "t3code://threads/env-1/thread-1",
    "t3code://pair?pairingUrl=x",
    "club://pair?pairingUrl=x",
    "club://connections/new?pairingUrl=x&autoConnect=1",
    "club-preview://settings/environment-new?pairingUrl=x",
    "t3code-dev://connections/new?pairingUrl=x&autoConnect=1",
    "t3code-preview://settings/usage?tab=limits",
  ])("rejects retired links %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(false);
  });

  it.each([
    "club://threads/env-1/thread-1",

    "club-dev://settings/usage?tab=limits",

    "club-preview://threads/env-1/thread-1",
    "https://club.example.test/threads/env/thread?prompt=Fix%20expo-development-client%20and%20club://expo-sharing",
  ])("handles path-bearing Club URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(true);
  });

  it.each([
    "club://expo-development-client/?url=x",
    "club-dev://expo-development-client/?url=x",
    "club://expo-sharing/anything",
    "club://oauth?code=abc",
    "club-dev://oauth?code=abc",
    "club://oauth?error=signin_error",
  ])("ignores lifecycle URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(false);
  });
});

describe("retired T3 Connect deep links", () => {
  it.each([
    "club://connect-onboarding",
    "club-dev://connect-onboarding/?source=x",
    "club://settings/waitlist",
    "club://settings/auth",
    "exp://192.168.1.2:8081/--/settings/auth",
  ])("ignores %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(false);
  });

  it.each([
    "club://settings",
    "club://settings/authors",
    "club://threads/env/thread?next=settings/auth",
    "club://threads/env/thread/files/scripts/connect-onboarding",
    "club://new/draft/files/settings/auth",
    "exp://192.168.1.2:8081/--/threads/env/thread/files/settings/waitlist",
  ])("still handles %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(true);
  });
});

describe("draft deep links", () => {
  it("opens the old draft URL on the thread screen with its draft identity", () => {
    const draft = { projectId: "project-1", environmentId: "env-1", draftId: "draft-1" };
    expect(
      restoreDraftLinkState(
        { routes: [{ name: "Home" }, { name: "Thread", params: draft }] },
        "/new/draft?draftId=draft-1",
      ),
    ).toEqual({
      index: 1,
      routes: [{ name: "Home" }, { name: "Thread", params: { draft } }],
    });
  });

  it.each([
    ["environment", "NewTaskEnvironment"],
    ["branch", "NewTaskBranch"],
    ["files", "NewTaskFiles"],
    ["files/src/index.ts", "NewTaskFile"],
    ["attachments/attachment-1", "NewTaskAttachment"],
    ["settings", "NewTaskThreadSettings"],
  ])("restores a draft beneath its %s screen", (path, name) => {
    const params = { environmentId: "env-1", projectId: "project-1" };
    const target = { name, params };
    expect(
      restoreDraftLinkState({ routes: [{ name: "Home" }, target] }, `/new/draft/${path}`),
    ).toEqual({
      index: 2,
      routes: [{ name: "Home" }, { name: "Thread", params: { draft: params } }, target],
    });
  });

  it("leaves live-thread and project-selection links unchanged", () => {
    const state = { routes: [{ name: "Thread", params: { threadId: "thread-1" } }] };
    expect(restoreDraftLinkState(state, "/threads/env-1/thread-1")).toBe(state);
    expect(restoreDraftLinkState(state, "/new")).toBe(state);
    expect(restoreDraftLinkState(undefined, "/new/draft")).toBeUndefined();
  });
});

describe("nested link routes", () => {
  const settingsLink = {
    routes: [
      { name: "Home" },
      {
        name: "SettingsSheet",
        state: {
          routes: [
            { name: "Settings" },
            { name: "SettingsEnvironmentNew", params: { pairingUrl: "x", autoConnect: "1" } },
          ],
        },
      },
    ],
  };

  it("finds a route the link opens inside a nested navigator", () => {
    expect(findLinkedRoute(settingsLink, ["SettingsEnvironmentNew"])?.params).toEqual({
      pairingUrl: "x",
      autoConnect: "1",
    });
    expect(findLinkedRoute(settingsLink, ["ConnectionsNew"])).toBeUndefined();
  });

  it("rewrites a nested route without touching the rest of the state", () => {
    const next = updateLinkedRoute(settingsLink, ["SettingsEnvironmentNew"], (route) => ({
      ...route,
      params: { pairingUrl: "x" },
    }));
    expect(findLinkedRoute(next, ["SettingsEnvironmentNew"])?.params).toEqual({ pairingUrl: "x" });
    expect(next?.routes[0]).toBe(settingsLink.routes[0]);
    expect(updateLinkedRoute(settingsLink, ["ConnectionsNew"], (route) => route)).toBe(
      settingsLink,
    );
  });
});

describe("findStackRoute", () => {
  const stack = (key: string, routes: NavigationState["routes"]) =>
    ({
      key,
      index: routes.length - 1,
      routeNames: routes.map((route) => route.name),
      routes,
      stale: false,
      type: "stack",
    }) as NavigationState;

  it("finds a nested screen with the navigator that holds it", () => {
    const root = stack("root", [
      { key: "home", name: "Home" },
      {
        key: "settings",
        name: "Settings",
        state: stack("settings-stack", [{ key: "new-task", name: "NewTaskProject" }]),
      },
    ]);
    expect(findStackRoute(root, "NewTaskProject")).toEqual({
      navigatorKey: "settings-stack",
      routeKey: "new-task",
      focused: true,
    });
  });

  it("reports whether the screen is its navigator's focused route", () => {
    const covered = stack("root", [
      { key: "new-task", name: "NewTaskProject" },
      { key: "add-project", name: "AddProject" },
    ]);
    expect(findStackRoute(covered, "NewTaskProject")?.focused).toBe(false);
    expect(findStackRoute(covered, "AddProject")?.focused).toBe(true);
  });

  it("prefers the top-most screen and reports a missing one", () => {
    const root = stack("root", [
      { key: "first", name: "NewTaskProject" },
      { key: "second", name: "NewTaskProject" },
    ]);
    expect(findStackRoute(root, "NewTaskProject")?.routeKey).toBe("second");
    expect(findStackRoute(root, "Thread")).toBeUndefined();
  });
});
