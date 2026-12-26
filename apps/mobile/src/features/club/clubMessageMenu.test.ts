import { describe, expect, it } from "vite-plus/test";

import { buildClubMessageMenuActions, parseClubMessageMenuEvent } from "./clubMessageMenu";

const identityResolve = ((message: string) => message) as Parameters<
  typeof buildClubMessageMenuActions
>[1];

describe("clubMessageMenu", () => {
  it("builds DM/Task assistant actions aligned with desktop hover bar plus Select text", () => {
    const actions = buildClubMessageMenuActions(
      {
        canQuote: true,
        canForward: true,
        hasText: true,
        canFork: true,
      },
      identityResolve,
    );

    expect(actions.map((action) => action.id)).toEqual([
      "quote",
      "forward",
      "copy",
      "select",
      "fork",
    ]);
    expect(parseClubMessageMenuEvent("fork")).toEqual({ kind: "fork" });
  });

  it("supports attachment-only forward without text actions and disables fork while busy", () => {
    const attachmentOnly = buildClubMessageMenuActions(
      {
        canQuote: false,
        canForward: true,
        hasText: false,
      },
      identityResolve,
    );
    expect(attachmentOnly.map((action) => action.id)).toEqual(["forward"]);

    const copyOnlyWithoutSelect = buildClubMessageMenuActions(
      {
        canQuote: false,
        canForward: false,
        hasText: true,
        canCopy: true,
        canSelectText: false,
      },
      identityResolve,
    );
    expect(copyOnlyWithoutSelect.map((action) => action.id)).toEqual(["copy"]);

    const busyFork = buildClubMessageMenuActions(
      {
        canQuote: false,
        canForward: false,
        hasText: true,
        canFork: true,
        forkBusy: true,
      },
      identityResolve,
    );
    expect(busyFork.find((action) => action.id === "fork")?.attributes).toEqual({
      disabled: true,
    });
  });

  it("preserves Hub room actions (retry, discard, quote, forward, copy, select, react, claim)", () => {
    const actions = buildClubMessageMenuActions(
      {
        canRetry: true,
        canQuote: true,
        hasText: true,
        canReact: true,
        claimAgents: [{ id: "agent-1", name: "Planner", online: true }],
      },
      identityResolve,
    );

    expect(actions.map((action) => action.id)).toEqual([
      "retry",
      "discard",
      "quote",
      "forward",
      "copy",
      "select",
      "react",
      "claim:agent-1",
    ]);
    expect(parseClubMessageMenuEvent("claim:agent-1")).toEqual({
      kind: "claim",
      agentId: "agent-1",
    });
    expect(parseClubMessageMenuEvent("react:👍")).toEqual({ kind: "react", emoji: "👍" });
  });
});
