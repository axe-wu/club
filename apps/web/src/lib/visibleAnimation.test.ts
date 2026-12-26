import { describe, expect, it, vi } from "vite-plus/test";
import { observeVisibleAnimation } from "./visibleAnimation";

describe("observeVisibleAnimation", () => {
  it("pauses animations on window blur and resumes on window focus while visible", () => {
    const windowListeners = new Map<string, Set<EventListener>>();
    const documentListeners = new Map<string, Set<EventListener>>();
    const observerState: {
      callback?: (
        entries: ReadonlyArray<{ target: Element; isIntersecting: boolean }>,
        source: object,
      ) => void;
      instance?: object;
    } = {};
    const styleValues = new Map<string, string>();
    const element = {
      style: {
        setProperty: (name: string, value: string) => {
          styleValues.set(name, value);
        },
      },
    } as unknown as HTMLElement;

    class FakeIntersectionObserver {
      constructor(
        callback: (
          entries: ReadonlyArray<{ target: Element; isIntersecting: boolean }>,
          source: object,
        ) => void,
      ) {
        observerState.callback = callback;
        observerState.instance = this;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    const fakeWindow = {
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      addEventListener: (type: string, listener: EventListener) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(listener);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        windowListeners.get(type)?.delete(listener);
      },
    };
    const fakeDocument = {
      visibilityState: "visible",
      hasFocus: () => true,
      addEventListener: (type: string, listener: EventListener) => {
        const set = documentListeners.get(type) ?? new Set();
        set.add(listener);
        documentListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        documentListeners.get(type)?.delete(listener);
      },
    };

    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    try {
      const cleanup = observeVisibleAnimation(element);
      expect(styleValues.get("--visible-animation-state")).toBe("paused");

      observerState.callback?.(
        [{ target: element, isIntersecting: true }],
        observerState.instance!,
      );
      expect(styleValues.get("--visible-animation-state")).toBe("running");

      for (const listener of windowListeners.get("blur") ?? []) {
        listener(new Event("blur"));
      }
      expect(styleValues.get("--visible-animation-state")).toBe("paused");
      expect(styleValues.get("--visible-animation-will-change")).toBe("auto");

      for (const listener of windowListeners.get("focus") ?? []) {
        listener(new Event("focus"));
      }
      expect(styleValues.get("--visible-animation-state")).toBe("running");

      cleanup?.();
      expect(windowListeners.get("focus")?.size ?? 0).toBe(0);
      expect(windowListeners.get("blur")?.size ?? 0).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
