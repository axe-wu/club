import type { HubMessage, HubRoom } from "@t3tools/contracts";

import type { ClubAccountSession } from "./clubAccountAuth";

export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url = "") {
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

export function makeClubAccountSession(
  overrides: Partial<Omit<ClubAccountSession, "user">> & {
    readonly user?: Partial<ClubAccountSession["user"]>;
  } = {},
): ClubAccountSession {
  const { user, ...rest } = overrides;
  return {
    hubUrl: "https://hub.example.test",
    token: "token-1",
    expiresAt: "2099-01-01T00:00:00.000Z",
    ...rest,
    user: {
      id: "user-1",
      name: "用户",
      account: "user_1",
      avatarUrl: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      ...user,
    },
  };
}

export function makeHubRoom(overrides: Partial<HubRoom> = {}): HubRoom {
  return {
    id: "room-1",
    kind: "group",
    visibility: "private",
    name: "测试群",
    description: null,
    parentRoomId: null,
    sourceSeq: null,
    ownerUserId: "user-1",
    assigneeAgentId: null,
    taskNumber: null,
    taskStatus: null,
    lastSeq: 0,
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: "2026-11-23T00:00:00.000Z",
    ...overrides,
  };
}

export function makeHubMessage(overrides: Partial<HubMessage> = {}): HubMessage {
  const seq = overrides.seq ?? 1;
  return {
    id: `msg-${seq}`,
    roomId: "room-1",
    seq,
    clientMsgId: null,
    senderKind: "user",
    senderId: "user-1",
    msgType: "text",
    body: { text: `m${seq}` },
    replyToSeq: null,
    mentions: [],
    createdAt: `2026-11-23T00:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    ...overrides,
  };
}
