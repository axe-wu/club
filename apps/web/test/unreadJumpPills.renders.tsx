import type { UnreadJumpTarget } from "@t3tools/client-runtime/unread-jump";
import { Profiler, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { render } from "./render";

import {
  useUnreadJumpPills,
  type UnreadJumpMeasuredDom,
} from "../src/components/chat/useUnreadJumpPills";

const SINGLE_TARGET: ReadonlyArray<UnreadJumpTarget> = [
  { id: "mention:3", kind: "mention", order: 3 },
];
const TWO_TARGETS: ReadonlyArray<UnreadJumpTarget> = [
  { id: "approval:2", kind: "approval", order: 2 },
  { id: "mention:3", kind: "mention", order: 3 },
];

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

describe("useUnreadJumpPills render overhead and target revocation", () => {
  it("produces zero extra commits across multi-frame offscreen scrolls, drops revoked targets, and detaches listeners after all targets are seen", async () => {
    let measureCalls = 0;
    let currentRange = { minOrder: 20, maxOrder: 30 };
    const commits: string[] = [];

    function Harness({ targets }: { readonly targets: ReadonlyArray<UnreadJumpTarget> }) {
      const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
      const { pills } = useUnreadJumpPills({
        scopeKey: "room-perf",
        viewport,
        targets,
        measureDom: (): UnreadJumpMeasuredDom => {
          measureCalls += 1;
          const mountedPositions = new Map<string, "visible">();
          for (const target of targets) {
            if (currentRange.minOrder <= target.order && currentRange.maxOrder >= target.order) {
              mountedPositions.set(target.id, "visible");
            }
          }
          return { mountedPositions, mountedOrderRange: currentRange };
        },
        onJump: () => {},
      });
      return (
        <div ref={setViewport} data-testid="vp">
          <span data-testid="pill-kinds">
            {pills.map((p) => `${p.kind}:${p.direction}`).join(",")}
          </span>
        </div>
      );
    }

    await using screen = await render(
      <Profiler id="unread-jump" onRender={(_id, phase) => commits.push(phase)}>
        <Harness targets={TWO_TARGETS} />
      </Profiler>,
      { router: false },
    );

    const vp = screen.container.querySelector<HTMLDivElement>('[data-testid="vp"]')!;
    await nextFrame();
    await nextFrame();
    expect(screen.container.querySelector('[data-testid="pill-kinds"]')?.textContent).toBe(
      "approval:up,mention:up",
    );

    // Revoke approval externally (e.g. handled on another device) without scrolling: approval pill disappears, mention stays
    await screen.rerender(
      <Profiler id="unread-jump" onRender={(_id, phase) => commits.push(phase)}>
        <Harness targets={SINGLE_TARGET} />
      </Profiler>,
    );
    await nextFrame();
    await nextFrame();
    expect(screen.container.querySelector('[data-testid="pill-kinds"]')?.textContent).toBe(
      "mention:up",
    );

    const commitsAfterRevoke = commits.length;
    // 10 distinct animation frames of offscreen scrolling (not coalesced in one frame): 0 extra React commits
    for (let i = 0; i < 10; i++) {
      currentRange = { minOrder: 20 + i * 5, maxOrder: 30 + i * 5 };
      vp.dispatchEvent(new Event("scroll"));
      await nextFrame();
    }
    expect(commits.length).toBe(commitsAfterRevoke);

    // Scroll remaining target into view and wait past the 260ms settle timer
    currentRange = { minOrder: 1, maxOrder: 10 };
    vp.dispatchEvent(new Event("scroll"));
    await new Promise((r) => setTimeout(r, 340));
    expect(screen.container.querySelector('[data-testid="pill-kinds"]')?.textContent).toBe("");

    // Once all targets are seen, listener is detached: 90 scrolls trigger 0 measureDom calls and 0 commits
    const commitsAfterSeen = commits.length;
    const measuresAfterSeen = measureCalls;
    for (let i = 0; i < 90; i++) {
      currentRange = { minOrder: 10 + i, maxOrder: 20 + i };
      vp.dispatchEvent(new Event("scroll"));
    }
    await nextFrame();
    expect(measureCalls).toBe(measuresAfterSeen);
    expect(commits.length).toBe(commitsAfterSeen);
  });
});
