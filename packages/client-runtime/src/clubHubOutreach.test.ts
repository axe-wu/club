import type { HubMessage, HubOutreach, HubOutreachRequest } from "@t3tools/contracts";
import { hubOutreachRequestRoute } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  canEditClubOutreach,
  canTargetEndClubOutreach,
  canTerminateClubOutreach,
  clubAgentDmCanCompose,
  clubAgentDmPeer,
  clubOutreachIdFromThreadId,
  clubOutreachRemainingParts,
  clubOutreachThreadId,
  collectOutreachDeliverables,
  combineClubOutreachTtlMinutes,
  makeClubHubOutreachClient,
  snapClubOutreachTtlMinutes,
} from "./clubHubOutreach.ts";

const NOW = Date.parse("2026-12-04T10:00:00.000Z");
const iso = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + offsetMs));

const outreach = (patch: Partial<HubOutreach> = {}): HubOutreach => ({
  id: "o-1",
  roomId: "r-1",
  ownerUserId: "u-owner",
  agentId: "a-1",
  targetUserId: "u-target",
  state: "active",
  endReason: null,
  goal: "约周五评审",
  openingText: "你好",
  maxTurns: 15,
  usedTurns: 4,
  expiresAt: iso(22 * 3_600_000 + 5 * 60_000),
  modelSelection: null,
  summary: null,
  flagged: null,
  startSeq: 1,
  createdAt: iso(-3_600_000),
  endedAt: null,
  updatedAt: iso(0),
  ...patch,
});

describe("clubHubOutreach", () => {
  it("splits remaining time into hours and minutes and clamps/snaps TTL minutes", () => {
    expect(clubOutreachRemainingParts(72 * 3_600_000)).toEqual({ hours: 72, minutes: 0 });
    expect(clubOutreachRemainingParts(90 * 60_000)).toEqual({ hours: 1, minutes: 30 });
    expect(clubOutreachRemainingParts(59 * 60_000)).toEqual({ hours: 0, minutes: 59 });
    expect(clubOutreachRemainingParts(10_000)).toEqual({ hours: 0, minutes: 1 });
    expect(clubOutreachRemainingParts(0)).toEqual({ hours: 0, minutes: 0 });
    expect(combineClubOutreachTtlMinutes(0, 0)).toBe(5);
    expect(combineClubOutreachTtlMinutes(72, 30)).toBe(72 * 60);
    expect(combineClubOutreachTtlMinutes(1, 58)).toBe(118);
    expect(snapClubOutreachTtlMinutes(12)).toBe(10);
    expect(snapClubOutreachTtlMinutes(58)).toBe(60);
    expect(snapClubOutreachTtlMinutes(1)).toBe(5);
    expect(snapClubOutreachTtlMinutes(5000)).toBe(72 * 60);
  });

  it("gates owner terminate/edit and colleague end permissions by outreach state", () => {
    expect(canTerminateClubOutreach(outreach())).toBe(true);
    expect(canTerminateClubOutreach(outreach({ state: "pending_approval" }))).toBe(true);
    expect(canTerminateClubOutreach(outreach({ state: "closing" }))).toBe(false);
    expect(canEditClubOutreach(outreach())).toBe(true);
    expect(canEditClubOutreach(outreach({ state: "done" }))).toBe(false);
    expect(canTargetEndClubOutreach({ open: true })).toBe(true);
    expect(canTargetEndClubOutreach({ open: false })).toBe(false);
  });

  it("maps the outreach task thread id both ways", () => {
    expect(clubOutreachThreadId("o-1")).toBe("club-outreach:o-1");
    expect(clubOutreachIdFromThreadId("club-outreach:o-1")).toBe("o-1");
    expect(clubOutreachIdFromThreadId("club-hub:r:a")).toBeNull();
    expect(clubOutreachIdFromThreadId("club-outreach:../x")).toBeNull();
  });

  it("finds the agent peer and its owner label for a colleague's DM", () => {
    const room = {
      kind: "dm_agent" as const,
      outreach: {
        id: "o-1",
        ownerUserId: "u-owner",
        agentId: "a-1",
        open: false,
        maxTurns: 15,
        usedTurns: 15,
        expiresAt: iso(0),
      },
    };
    const members = [
      { actorKind: "user" as const, actorId: "u-target" },
      { actorKind: "agent" as const, actorId: "a-1" },
    ];
    expect(clubAgentDmPeer(room, members)).toEqual(members[1]);
    expect(clubAgentDmPeer({ kind: "group" }, members)).toBeUndefined();
    expect(clubAgentDmCanCompose(room)).toBe(false);
    expect(clubAgentDmCanCompose({ kind: "dm_agent" })).toBe(true);
    expect(clubAgentDmCanCompose({ kind: "dm_human" })).toBe(true);
  });

  it("collects unique colleague attachments across summary and transcript", () => {
    const ppt = {
      id: "att-1",
      name: "季度汇报.pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      sizeBytes: 1024,
    };
    const img = {
      id: "att-2",
      name: "slide.png",
      mimeType: "image/png",
      sizeBytes: 512,
    };
    const ownFile = {
      id: "att-own",
      name: "draft.txt",
      mimeType: "text/plain",
      sizeBytes: 16,
    };
    const msg = (
      senderKind: HubMessage["senderKind"],
      senderId: string,
      attachments?: HubMessage["attachments"],
    ): Pick<HubMessage, "senderKind" | "senderId" | "attachments"> => ({
      senderKind,
      senderId,
      ...(attachments ? { attachments } : {}),
    });
    expect(
      collectOutreachDeliverables(
        [ppt],
        [msg("agent", "a-1", [ownFile]), msg("user", "u-target", [ppt, img])],
        "a-1",
      ).map((file) => file.id),
    ).toEqual(["att-1", "att-2"]);
  });

  it("routes requests to the Hub endpoints and decodes results", async () => {
    const requests: HubOutreachRequest[] = [];
    const client = makeClubHubOutreachClient(async (request) => {
      requests.push(request);
      if (request.op === "messages") return { messages: [], hasMore: false };
      if (request.op === "block") return { agentId: request.agentId, blocked: true };
      if (request.op === "end") {
        return {
          outreach: {
            id: "o-1",
            ownerUserId: "u-owner",
            agentId: "a-1",
            open: false,
            maxTurns: 15,
            usedTurns: 4,
            expiresAt: iso(3_600_000),
          },
        };
      }
      return { outreach: outreach({ state: "closing", endReason: "terminated" }) };
    });
    expect((await client.terminate("o-1")).state).toBe("closing");
    expect((await client.end("o-1")).open).toBe(false);
    expect((await client.update("o-1", { maxTurns: 10, ttlMs: 30 * 60_000 })).id).toBe("o-1");
    expect(await client.block("a-1")).toEqual({ agentId: "a-1", blocked: true });
    expect(await client.messages("o-1", 3)).toEqual({ messages: [], hasMore: false });
    expect(requests.map((request) => hubOutreachRequestRoute(request))).toEqual([
      { path: "outreaches/o-1/terminate", body: {} },
      { path: "outreaches/o-1/end", body: {} },
      { path: "outreaches/o-1/update", body: { maxTurns: 10, ttlMs: 30 * 60_000 } },
      { path: "agents/a-1/outreach-block", body: {} },
      { path: "outreaches/o-1/messages?afterSeq=3" },
    ]);
    expect(hubOutreachRequestRoute({ op: "unblock", agentId: "a-1" })).toEqual({
      path: "agents/a-1/outreach-block",
      method: "DELETE",
    });
    expect(hubOutreachRequestRoute({ op: "custodyRead" })).toEqual({ path: "custody" });
    expect(
      hubOutreachRequestRoute({
        op: "custodyStart",
        agentId: "party",
        greeting: "开会中",
        durationMinutes: 120,
      }),
    ).toEqual({
      path: "custody",
      body: { agentId: "party", greeting: "开会中", durationMinutes: 120 },
    });
    expect(hubOutreachRequestRoute({ op: "custodyStop" })).toEqual({
      path: "custody/stop",
      body: {},
    });
    expect(hubOutreachRequestRoute({ op: "noteOnly", outreachId: "o-1" })).toEqual({
      path: "outreaches/o-1/note-only",
      body: {},
    });
  });
});
