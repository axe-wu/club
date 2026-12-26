import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

const navigateMock = vi.fn();
const historyGoMock = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
}));

import {
  getAppModalReturnThreadTarget,
  startMainAppLocationTracking,
  useCloseAppModal,
} from "./mainAppLocation";

interface MockLocation {
  pathname: string;
  href: string;
  state: { __TSR_index: number };
}

function createMockRouter(initial: MockLocation, params: Record<string, string> = {}) {
  const listeners = new Set<() => void>();
  const state = {
    location: initial,
    matches: [{ params }],
  };
  const router = {
    state,
    history: {
      go: historyGoMock,
      subscribe: vi.fn(() => () => {}),
    },
    subscribe: (_event: string, listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const emit = (next: MockLocation, nextParams: Record<string, string> = {}) => {
    state.location = next;
    state.matches = [{ params: nextParams }];
    for (const listener of listeners) listener();
  };
  return { router: router as unknown as AnyRouter, emit };
}

describe("mainAppLocation", () => {
  it("replaces directly back to the workspace route when closing settings without stepping back in history", () => {
    navigateMock.mockReset();
    historyGoMock.mockReset();

    const { router, emit } = createMockRouter({
      pathname: "/welcome",
      href: "/welcome",
      state: { __TSR_index: 0 },
    });
    const stop = startMainAppLocationTracking(router);

    emit(
      {
        pathname: "/env-1/thread-1",
        href: "/env-1/thread-1",
        state: { __TSR_index: 1 },
      },
      { environmentId: "env-1", threadId: "thread-1" },
    );
    emit({
      pathname: "/settings/general",
      href: "/settings/general",
      state: { __TSR_index: 2 },
    });
    emit({
      pathname: "/settings/diagnostics",
      href: "/settings/diagnostics",
      state: { __TSR_index: 3 },
    });

    const close = useCloseAppModal();
    close();

    expect(historyGoMock).not.toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalledExactlyOnceWith({
      href: "/env-1/thread-1",
      replace: true,
    });
    expect(getAppModalReturnThreadTarget()).toEqual({
      kind: "server",
      threadRef: { environmentId: "env-1", threadId: "thread-1" },
    });
    stop();
  });

  it("ignores shell-less routes and strips assistant citation hashes from the return target", () => {
    navigateMock.mockReset();
    historyGoMock.mockReset();

    const { router, emit } = createMockRouter(
      {
        pathname: "/env-1/thread-2",
        href: "/env-1/thread-2#assistant-citation=abc",
        state: { __TSR_index: 0 },
      },
      { environmentId: "env-1", threadId: "thread-2" },
    );
    const stop = startMainAppLocationTracking(router);

    for (const path of ["/pair", "/connect", "/connect-agent", "/approve-agent", "/guest"]) {
      emit({
        pathname: path,
        href: path,
        state: { __TSR_index: 1 },
      });
    }
    emit({
      pathname: "/settings/providers",
      href: "/settings/providers",
      state: { __TSR_index: 2 },
    });

    const close = useCloseAppModal();
    close();

    expect(historyGoMock).not.toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalledExactlyOnceWith({
      href: "/env-1/thread-2",
      replace: true,
    });
    stop();
  });
});
