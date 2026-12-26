import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  SUBMENU_CLOSE_DELAY_MS,
  SUBMENU_OPEN_DELAY_MS,
  dismissContextMenu,
  isPointInSafeTriangle,
  showContextMenuFallback,
} from "./contextMenuFallback";

type EventHandler = (event: Record<string, unknown>) => void;

class FakeElement {
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, EventHandler[]>();
  parent: FakeElement | null = null;
  className = "";
  textContent = "";
  type = "";
  disabled = false;
  tabIndex = 0;
  isConnected = false;
  hovered = false;
  rect = { left: 0, right: 160, top: 0, bottom: 28, width: 160, height: 28 };

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  appendChild(child: FakeElement) {
    child.parent = this;
    child.isConnected = this.isConnected;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) {
      this.parent.children.splice(index, 1);
    }
    this.parent = null;
    this.isConnected = false;
  }

  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
  }

  getAttribute(key: string) {
    return this.attributes.get(key) ?? null;
  }

  addEventListener(type: string, handler: EventHandler) {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: Record<string, unknown> = {}) {
    for (const handler of this.listeners.get(type) ?? []) {
      handler(event);
    }
  }

  getBoundingClientRect() {
    return this.rect;
  }

  matches(selector: string) {
    return selector === ":hover" ? this.hovered : false;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((child) => child.contains(target));
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (selector === "button" && child.tagName === "button") {
          results.push(child);
        } else if (
          selector === "button:not(:disabled)" &&
          child.tagName === "button" &&
          !child.disabled
        ) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus() {
    const doc = globalThis.document as unknown as { activeElement: FakeElement | null };
    const previous = doc.activeElement;
    if (previous && previous !== this) {
      previous.dispatch("blur", { target: previous });
    }
    doc.activeElement = this;
    this.dispatch("focus", { target: this });
  }

  click() {
    this.dispatch("click", { preventDefault: () => {} });
  }

  scrollIntoView() {}
}

function createFakeDom() {
  const body = new FakeElement("body");
  body.isConnected = true;
  const docListeners = new Map<string, EventHandler[]>();
  const winListeners = new Map<string, EventHandler[]>();

  const fakeDocument = {
    body,
    activeElement: null as FakeElement | null,
    createElement: (tag: string) => new FakeElement(tag),
    addEventListener: (type: string, handler: EventHandler) => {
      const list = docListeners.get(type) ?? [];
      list.push(handler);
      docListeners.set(type, list);
    },
    removeEventListener: (type: string, handler: EventHandler) => {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch: (type: string, event: Record<string, unknown> = {}) => {
      for (const handler of docListeners.get(type) ?? []) {
        handler(event);
      }
    },
  };

  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type: string, handler: EventHandler) => {
      const list = winListeners.get(type) ?? [];
      list.push(handler);
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, handler: EventHandler) => {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  return { body, fakeDocument, fakeWindow };
}

describe("isPointInSafeTriangle", () => {
  const rightSubmenuRect = { left: 200, right: 360, top: 80, bottom: 200 };
  const leftSubmenuRect = { left: 40, right: 200, top: 80, bottom: 200 };

  it("returns true while moving diagonally toward a right-side submenu", () => {
    const origin = { x: 120, y: 100 };
    expect(isPointInSafeTriangle({ x: 160, y: 140 }, origin, rightSubmenuRect)).toBe(true);
    expect(isPointInSafeTriangle({ x: 190, y: 80 }, origin, rightSubmenuRect)).toBe(true);
  });

  it("returns false when moving vertically away from the submenu corridor", () => {
    const origin = { x: 120, y: 100 };
    expect(isPointInSafeTriangle({ x: 120, y: 160 }, origin, rightSubmenuRect)).toBe(false);
    expect(isPointInSafeTriangle({ x: 100, y: 110 }, origin, rightSubmenuRect)).toBe(false);
  });

  it("supports left-flipped submenus", () => {
    const origin = { x: 280, y: 100 };
    expect(isPointInSafeTriangle({ x: 240, y: 140 }, origin, leftSubmenuRect)).toBe(true);
    expect(isPointInSafeTriangle({ x: 280, y: 160 }, origin, leftSubmenuRect)).toBe(false);
  });
});

describe("showContextMenuFallback submenu behavior", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const { fakeDocument, fakeWindow } = createFakeDom();
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
  });

  afterEach(() => {
    dismissContextMenu(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits SUBMENU_OPEN_DELAY_MS before opening on hover and keeps only one highlighted row per level", async () => {
    const menuPromise = showContextMenuFallback(
      [
        { id: "rename", label: "Rename" },
        {
          id: "copy",
          label: "Copy",
          children: [
            { id: "copy-path", label: "Path" },
            { id: "copy-id", label: "Thread ID" },
          ],
        },
        { id: "delete", label: "Delete", destructive: true },
      ],
      { x: 20, y: 40 },
    );

    const body = (globalThis.document as unknown as { body: FakeElement }).body;
    const rootMenu = body.children[0]!;
    const [renameBtn, copyBtn, deleteBtn] = rootMenu.querySelectorAll("button") as [
      FakeElement,
      FakeElement,
      FakeElement,
    ];
    copyBtn.rect = { left: 20, right: 180, top: 72, bottom: 100, width: 160, height: 28 };

    renameBtn.dispatch("mouseenter", { clientX: 80, clientY: 50 });
    expect(renameBtn.dataset.highlighted).toBe("true");
    expect(copyBtn.dataset.highlighted).toBe("false");

    copyBtn.dispatch("mouseenter", { clientX: 100, clientY: 84 });
    expect(renameBtn.dataset.highlighted).toBe("false");
    expect(copyBtn.dataset.highlighted).toBe("true");
    expect(deleteBtn.dataset.highlighted).toBe("false");
    expect(body.children).toHaveLength(1);

    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY_MS - 1);
    expect(body.children).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(body.children).toHaveLength(2);
    expect(copyBtn.getAttribute("aria-expanded")).toBe("true");

    const highlightedInRoot = rootMenu
      .querySelectorAll("button")
      .filter((btn) => btn.dataset.highlighted === "true");
    expect(highlightedInRoot).toHaveLength(1);

    dismissContextMenu(false);
    await expect(menuPromise).resolves.toBeNull();
  });

  it("preserves open submenu during diagonal safe-triangle travel and closes after closeDelay if pointer lingers on sibling", async () => {
    const menuPromise = showContextMenuFallback(
      [
        {
          id: "copy",
          label: "Copy",
          children: [
            { id: "copy-path", label: "Path" },
            { id: "copy-id", label: "Thread ID" },
          ],
        },
        { id: "archive", label: "Archive" },
      ],
      { x: 20, y: 40 },
    );

    const body = (globalThis.document as unknown as { body: FakeElement }).body;
    const rootMenu = body.children[0]!;
    const [copyBtn, archiveBtn] = rootMenu.querySelectorAll("button") as [FakeElement, FakeElement];
    copyBtn.rect = { left: 20, right: 180, top: 44, bottom: 72, width: 160, height: 28 };

    copyBtn.dispatch("mouseenter", { clientX: 100, clientY: 58 });
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY_MS);
    expect(body.children).toHaveLength(2);

    const childMenu = body.children[1]!;
    childMenu.rect = { left: 184, right: 344, top: 44, bottom: 130, width: 160, height: 86 };

    copyBtn.dispatch("mousemove", { clientX: 100, clientY: 58 });
    copyBtn.dispatch("mouseleave", { clientX: 110, clientY: 72 });

    // Diagonal point crossing Archive toward the bottom of the child submenu.
    archiveBtn.hovered = true;
    archiveBtn.dispatch("mouseenter", { clientX: 150, clientY: 92 });
    expect(body.children).toHaveLength(2);
    expect(copyBtn.dataset.highlighted).toBe("true");
    expect(archiveBtn.dataset.highlighted).toBe("false");

    // Entering the child submenu before closeDelay cancels the pending close.
    archiveBtn.hovered = false;
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY_MS - 20);
    childMenu.dispatch("mouseenter", { clientX: 192, clientY: 100 });
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY_MS);
    expect(body.children).toHaveLength(2);

    // Lingering on the sibling past SUBMENU_CLOSE_DELAY_MS closes the submenu and highlights Archive.
    copyBtn.dispatch("mousemove", { clientX: 100, clientY: 58 });
    copyBtn.dispatch("mouseleave", { clientX: 110, clientY: 72 });
    archiveBtn.hovered = true;
    archiveBtn.dispatch("mouseenter", { clientX: 150, clientY: 92 });
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY_MS);

    expect(body.children).toHaveLength(1);
    expect(copyBtn.dataset.highlighted).toBe("false");
    expect(archiveBtn.dataset.highlighted).toBe("true");

    dismissContextMenu(false);
    await expect(menuPromise).resolves.toBeNull();
  });
});
