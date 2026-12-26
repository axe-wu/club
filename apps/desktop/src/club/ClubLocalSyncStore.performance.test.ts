import { describe, expect, it } from "vite-plus/test";
import type { HubMessage, HubRoom, HubRoomMember } from "@t3tools/contracts";

import { openClubLocalSyncStore } from "./ClubLocalSyncStore.ts";

const isoAtOffsetSeconds = (offsetSeconds: number) => {
  const totalSeconds = offsetSeconds % 86_400;
  const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const ss = String(totalSeconds % 60).padStart(2, "0");
  return `2026-12-01T${hh}:${mm}:${ss}.000Z`;
};

describe("Desktop ClubLocalSyncStore hot-path performance invariants", () => {
  it("listRoomSummaries tracks latest_self_mention_seq across 300 rooms x 30 unread msgs", () => {
    const store = openClubLocalSyncStore(":memory:", "u1");

    const rooms: HubRoom[] = [];
    const members: HubRoomMember[] = [];
    const messages: HubMessage[] = [];
    for (let r = 0; r < 300; r++) {
      const roomId = `room-${r}`;
      rooms.push({
        id: roomId,
        kind: "group",
        name: `Room ${r}`,
        description: null,
        visibility: "private",
        ownerUserId: "u1",
        parentRoomId: null,
        sourceSeq: null,
        taskNumber: null,
        assigneeAgentId: null,
        taskStatus: null,
        lastSeq: 30,
        createdAt: isoAtOffsetSeconds(0),
        updatedAt: isoAtOffsetSeconds(r),
      });
      members.push(
        {
          roomId,
          actorKind: "user",
          actorId: "u1",
          joinedAt: isoAtOffsetSeconds(0),
          lastReadSeq: 0,
        },
        {
          roomId,
          actorKind: "user",
          actorId: "u2",
          joinedAt: isoAtOffsetSeconds(0),
          lastReadSeq: 0,
        },
      );
      for (let m = 1; m <= 30; m++) {
        messages.push({
          id: `dm-${r}-${m}`,
          roomId,
          seq: m,
          senderKind: "user",
          senderId: "u2",
          msgType: "text",
          body: { text: `Message ${m} in room ${r}: ${"详情内容".repeat(40)}` },
          mentions:
            m % 3 === 0
              ? [{ actorKind: "user", actorId: m === 30 && r % 2 === 0 ? "u1" : "u3" }]
              : [],
          replyToSeq: null,
          clientMsgId: null,
          createdAt: isoAtOffsetSeconds(m),
        });
      }
    }

    store.applySyncDelta({
      type: "sync.delta",
      metadataCursor: "1:1:",
      rooms,
      members,
      actors: {
        users: [
          {
            id: "u1",
            memberId: "M1",
            name: "Me",
            account: "me",
            avatarUrl: null,
            createdAt: isoAtOffsetSeconds(0),
          },
          {
            id: "u2",
            memberId: "M2",
            name: "Bob",
            account: "bob",
            avatarUrl: null,
            createdAt: isoAtOffsetSeconds(0),
          },
        ],
        agents: [],
      },
      messages,
      reactions: [],
      approvals: [],
      roomPrefs: [],
      hasMore: false,
    });

    const first = store.listRoomSummaries();
    expect(first.length).toBe(300);
    expect(first.filter((r) => r.hasUnreadMention).length).toBe(150);

    // Marking room-0 read up to seq 30 clears its unread mention immediately.
    store.enqueueRead("room-0", 30);
    const updated = store.listRoomSummaries(["room-0"]);
    expect(updated[0]?.hasUnreadMention).toBe(false);

    store.close();
  });
});
