import type { DesktopBridge, DesktopPrimaryBackendStartupState } from "@t3tools/contracts";

type StartupBridge = Pick<
  DesktopBridge,
  "getPrimaryBackendStartupState" | "onPrimaryBackendStartupStateChanged"
>;

// Subscribe before reading. A snapshot arriving after an event must never undo that event.
export function observeDesktopStartup(
  bridge: StartupBridge | undefined,
  onChange: (state: DesktopPrimaryBackendStartupState) => void,
) {
  if (!bridge?.getPrimaryBackendStartupState || !bridge.onPrimaryBackendStartupStateChanged) return;
  let active = true;
  let current: DesktopPrimaryBackendStartupState | undefined;
  const update = (state: DesktopPrimaryBackendStartupState) => {
    if (!active) return;
    current = state;
    onChange(state);
  };
  const unsubscribe = bridge.onPrimaryBackendStartupStateChanged(update);
  const initial = bridge.getPrimaryBackendStartupState().then(
    (state) => {
      if (!current) update(state);
    },
    () => undefined,
  );
  return {
    get current() {
      return current;
    },
    async read() {
      if (!current) await initial;
      return current;
    },
    dispose() {
      active = false;
      unsubscribe();
    },
  };
}

let desktopBearerTokenPromise: Promise<string> | null = null;

export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }
  const bridge = window.desktopBridge;
  if (!bridge) {
    return Promise.resolve(null);
  }

  desktopBearerTokenPromise ??= bridge.getLocalEnvironmentBearerToken().catch((error) => {
    desktopBearerTokenPromise = null;
    throw error;
  });
  return desktopBearerTokenPromise;
}

export function __resetDesktopPrimaryAuthForTests(): void {
  desktopBearerTokenPromise = null;
}
