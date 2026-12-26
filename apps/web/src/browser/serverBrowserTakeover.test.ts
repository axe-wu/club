import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { describe, expect, it } from "vite-plus/test";

import {
  canRequestClickTakeover,
  type PendingTakeoverClick,
  resolveTakeoverOnControl,
  TAKEOVER_CLICK_TIMEOUT_MS,
  updatePendingTakeoverPointer,
} from "./serverBrowserTakeover";

const makeControl = (overrides: Partial<PreviewStreamControl> = {}): PreviewStreamControl => ({
  canOperate: true,
  controller: "agent",
  generation: 1,
  dialog: null,
  ...overrides,
});

const makePending = (overrides: Partial<PendingTakeoverClick> = {}): PendingTakeoverClick => ({
  pointerId: 1,
  pointerType: "mouse",
  x: 120,
  y: 80,
  clientX: 220,
  clientY: 180,
  modifiers: 0,
  timeStamp: 1_000,
  requestedAt: 1_000,
  released: false,
  ...overrides,
});

describe("serverBrowserTakeover", () => {
  it("only allows primary-button takeover requests when interactive and authorized", () => {
    expect(
      canRequestClickTakeover({
        interactive: true,
        control: makeControl({ controller: "agent" }),
        button: 0,
      }),
    ).toBe(true);
    expect(
      canRequestClickTakeover({
        interactive: true,
        control: makeControl({ controller: "unclaimed" }),
        button: 0,
      }),
    ).toBe(true);
    expect(
      canRequestClickTakeover({
        interactive: false,
        control: makeControl({ controller: "agent" }),
        button: 0,
      }),
    ).toBe(false);
    expect(
      canRequestClickTakeover({
        interactive: true,
        control: makeControl({ canOperate: false, controller: "agent" }),
        button: 0,
      }),
    ).toBe(false);
    expect(
      canRequestClickTakeover({
        interactive: true,
        control: makeControl({ controller: "another-viewer" }),
        button: 0,
      }),
    ).toBe(false);
    expect(
      canRequestClickTakeover({
        interactive: true,
        control: makeControl({ controller: "agent" }),
        button: 2,
      }),
    ).toBe(false);
  });

  it("never dispatches before approval and dispatches once when control becomes you", () => {
    const started = makePending();
    const released = updatePendingTakeoverPointer(started, {
      type: "pointerup",
      pointerId: 1,
      clientX: 221,
      clientY: 181,
    });
    expect(released?.released).toBe(true);

    // An older in-flight agent status keeps waiting without dispatching.
    expect(resolveTakeoverOnControl(released, makeControl({ controller: "agent" }), 1_050)).toEqual(
      { kind: "wait" },
    );

    const granted = resolveTakeoverOnControl(
      released,
      makeControl({ controller: "you", generation: 2 }),
      1_100,
    );
    expect(granted).toEqual({ kind: "dispatch", click: released });
  });

  it("cancels without dispatching on denial, read-only downgrade, drag, cancel, or timeout", () => {
    const pending = makePending();
    expect(
      resolveTakeoverOnControl(pending, makeControl({ controller: "another-viewer" }), 1_050),
    ).toEqual({ kind: "cancel" });
    expect(
      resolveTakeoverOnControl(
        pending,
        makeControl({ canOperate: false, controller: "you" }),
        1_050,
      ),
    ).toEqual({ kind: "cancel" });
    expect(resolveTakeoverOnControl(pending, null, 1_050)).toEqual({ kind: "cancel" });
    expect(
      resolveTakeoverOnControl(
        pending,
        makeControl({ controller: "you" }),
        pending.requestedAt + TAKEOVER_CLICK_TIMEOUT_MS,
      ),
    ).toEqual({ kind: "cancel" });

    expect(
      updatePendingTakeoverPointer(pending, {
        type: "pointercancel",
        pointerId: 1,
        clientX: 220,
        clientY: 180,
      }),
    ).toBeNull();
    expect(
      updatePendingTakeoverPointer(pending, {
        type: "pointermove",
        pointerId: 1,
        clientX: 260,
        clientY: 180,
      }),
    ).toBeNull();
  });
});
