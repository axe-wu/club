import type {
  HubAgentApproval,
  HubMessage,
  HubMessageReaction,
  HubRoom,
  HubRoomMember,
  HubServerFrame,
  HubUser,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createWebClubHubBridge } from "./webClubHubBridge.ts";
import { createAuthedWebClubAuth, FakeWebSocket } from "./webClubHubTestFixtures.ts";

const isoAtOffsetSeconds = (offsetSeconds: number) => {
  const totalSeconds = offsetSeconds % 86_400;
  const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const ss = String(totalSeconds % 60).padStart(2, "0");
  return `2026-12-01T${hh}:${mm}:${ss}.000Z`;
};

describe("webClubHubBridge hot-path performance invariants", () => {
  it("batches sync.delta and performs zero localStorage IO across 200 live incoming msg.new frames", async () => {
    const me: HubUser = {
      id: "user-me",
      memberId: "ME1234",
      name: "Owner",
      account: "me_example",
      avatarUrl: null,
      createdAt: "2026-11-27T00:00:00.000Z",
    };
    const peer: HubUser = {
      id: "user-peer",
      memberId: "PE5678",
      name: "Bob",
      account: "bob_example",
      avatarUrl: null,
      createdAt: "2026-11-27T00:00:00.000Z",
    };
    const fetchImpl: typeof fetch = (async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/hub/me") {
        return new Response(JSON.stringify(me), { status: 200 });
      }
      if (url.pathname === "/api/hub/ws-ticket" && method === "POST") {
        return new Response(
          JSON.stringify({
            ticket: "ws-ticket-1",
            expiresAt: "2026-12-27T00:00:00.000Z",
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const { auth, localStorage } = createAuthedWebClubAuth({ user: me, fetchImpl });
    const sockets: FakeWebSocket[] = [];
    const bridge = createWebClubHubBridge({
      auth,
      fetchImpl,
      localStorage,
      nowIso: () => "2026-11-27T02:00:00.000Z",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    await auth.getClubAuthSession();
    const unsub = bridge.onClubHubEvent(() => {});
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const ws = sockets[0]!;
    ws.open();

    const rooms: HubRoom[] = [];
    const members: HubRoomMember[] = [];
    const messages: HubMessage[] = [];
    const reactions: HubMessageReaction[] = [];
    const approvals: HubAgentApproval[] = [];

    for (let r = 0; r < 100; r++) {
      const roomId = `room-${r}`;
      rooms.push({
        id: roomId,
        kind: "group",
        name: `Group ${r}`,
        description: null,
        visibility: "private",
        ownerUserId: me.id,
        parentRoomId: null,
        sourceSeq: null,
        taskNumber: null,
        assigneeAgentId: null,
        taskStatus: null,
        lastSeq: 100,
        createdAt: isoAtOffsetSeconds(0),
        updatedAt: isoAtOffsetSeconds(r),
      });
      members.push({
        roomId,
        actorKind: "user",
        actorId: me.id,
        joinedAt: isoAtOffsetSeconds(0),
        lastReadSeq: 100,
      });
      for (let m = 1; m <= 100; m++) {
        messages.push({
          id: `msg-${r}-${m}`,
          roomId,
          seq: m,
          senderKind: "user",
          senderId: peer.id,
          msgType: "text",
          body: { text: `Message ${m} in room ${r}` },
          mentions: [],
          replyToSeq: null,
          clientMsgId: null,
          createdAt: isoAtOffsetSeconds(m),
        });
      }
    }
    for (let i = 0; i < 600; i++) {
      reactions.push({
        roomId: "room-0",
        messageSeq: (i % 100) + 1,
        actorKind: "user",
        actorId: `u-${i % 20}`,
        emoji: `e${i % 6}`,
        createdAt: isoAtOffsetSeconds(i),
      });
    }
    for (let i = 0; i < 200; i++) {
      approvals.push({
        id: `appr-${i}`,
        roomId: "room-0",
        agentId: "agent-1",
        ownerUserId: me.id,
        requestSeq: (i % 100) + 1,
        requesterUserId: peer.id,
        status: "approved",
        decisionSeq: null,
        taskRoomId: null,
        scope: null,
        revokedAt: null,
        createdAt: isoAtOffsetSeconds(i),
      });
    }

    const deltaFrame: HubServerFrame = {
      type: "sync.delta",
      metadataCursor: "100:100:",
      rooms,
      members,
      actors: { users: [me, peer], agents: [] },
      messages,
      reactions,
      approvals,
      roomPrefs: [],
      hasMore: false,
    };

    localStorage.resetOpCount();
    ws.receive(deltaFrame);

    const opsAfterDelta = localStorage.opCount;
    for (let i = 1; i <= 200; i++) {
      ws.receive({
        type: "msg.new",
        message: {
          id: `live-msg-${i}`,
          roomId: "room-0",
          seq: 100 + i,
          senderKind: "user",
          senderId: peer.id,
          msgType: "text",
          body: { text: `Live message ${i}` },
          mentions: [],
          replyToSeq: null,
          clientMsgId: null,
          createdAt: isoAtOffsetSeconds(100 + i),
        },
      });
    }
    const opsDuringMsgs = localStorage.opCount - opsAfterDelta;
    expect(opsDuringMsgs).toBe(0);
    const snapshot = await bridge.getClubHubRoomSnapshot({ roomId: "room-0", limit: 300 });
    expect(snapshot?.messages.length).toBe(300);
    expect(snapshot?.reactions.length).toBe(300);
    expect(snapshot?.approvals.length).toBe(200);
    unsub();
    bridge.dispose();
  });
});
