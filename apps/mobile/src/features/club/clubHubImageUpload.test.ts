import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const fsState = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn().mockResolvedValue(undefined),
  deleteItemAsync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: vi.fn(),
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: () => {} })),
  },
}));
vi.mock("expo-file-system", () => {
  class FakeDirectory {
    readonly uri: string;
    exists = true;
    constructor(parent: { uri?: string } | string, name?: string) {
      const base = typeof parent === "string" ? parent : (parent.uri ?? "file:///cache");
      this.uri = name ? `${base.replace(/\/$/, "")}/${name}` : base;
    }
    create() {
      this.exists = true;
    }
    delete() {
      this.exists = false;
      for (const key of fsState.files.keys()) {
        if (key.startsWith(this.uri)) fsState.files.delete(key);
      }
    }
  }
  class FakeFile {
    readonly uri: string;
    constructor(parent: { uri?: string } | string, name?: string) {
      const base = typeof parent === "string" ? parent : (parent.uri ?? "file:///cache");
      this.uri = name ? `${base.replace(/\/$/, "")}/${name}` : base;
    }
    get exists() {
      return fsState.files.has(this.uri);
    }
    get size() {
      return fsState.files.get(this.uri)?.byteLength ?? 0;
    }
    async copy(target: FakeFile) {
      const data = fsState.files.get(this.uri) ?? new Uint8Array([137, 80, 78, 71]);
      fsState.files.set(target.uri, new Uint8Array(data));
    }
    delete() {
      fsState.files.delete(this.uri);
    }
    open() {
      const data = fsState.files.get(this.uri) ?? new Uint8Array();
      let offset = 0;
      return {
        readBytes: async (count: number) => {
          const slice = data.subarray(offset, offset + count);
          offset += slice.byteLength;
          return slice;
        },
        close: () => {},
      };
    }
  }
  return {
    Directory: FakeDirectory,
    File: FakeFile,
    FileMode: { ReadOnly: "r" },
    Paths: { cache: "file:///cache" },
  };
});
vi.mock("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg", PNG: "png" },
  ImageManipulator: {
    manipulate: () => ({
      resize: () => ({
        renderAsync: async () => ({
          width: 640,
          height: 480,
          saveAsync: async () => {
            const uri = "file:///cache/thumb-0.jpg";
            fsState.files.set(uri, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
            return { uri };
          },
          release: () => {},
        }),
      }),
      renderAsync: async () => ({
        width: 1600,
        height: 1200,
        saveAsync: async () => {
          const uri = "file:///cache/thumb-0.jpg";
          fsState.files.set(uri, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
          return { uri };
        },
        release: () => {},
      }),
    }),
  },
}));
vi.mock("../../lib/uuid", () => {
  let seq = 0;
  return { uuidv4: () => `uuid-${++seq}` };
});

import {
  applyClubHubSessionForTest,
  discardClubHubMessage,
  enqueueClubHubAttachmentMessage,
  getClubHubRoomSnapshotForTest,
  resetClubHubClientForTest,
  retryClubHubMessage,
} from "./clubHubClient";
import { mobileRoomImageCache, mobileRoomImageCacheKey } from "./clubHubImageCache";
import { FakeWebSocket, makeClubAccountSession, makeHubRoom } from "./clubTestFixtures";

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

afterEach(() => {
  resetClubHubClientForTest();
  fsState.files.clear();
  FakeWebSocket.instances = [];
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
});

describe("mobile optimistic Hub image upload & multipart thumbnails", () => {
  it("optimistically renders local image, appends thumbnail-0 + dimensions, retries idempotently, seeds cache on commit, and cleans up on discard", async () => {
    const sourceUri = "file:///photos/original.png";
    // Large enough (> 256 KiB) to trigger thumbnail generation, keeping original untouched.
    const originalBytes = new Uint8Array(300_000);
    originalBytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    fsState.files.set(sourceUri, originalBytes);

    const capturedForms: FormData[] = [];
    let uploadAttempt = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/attachment-messages")) {
        uploadAttempt += 1;
        capturedForms.push(init?.body as FormData);
        if (uploadAttempt === 1) {
          return new Response(JSON.stringify({ message: "server busy" }), { status: 503 });
        }
        const form = init?.body as FormData | undefined;
        const meta = JSON.parse(String(form?.get("message"))) as {
          clientMsgId: string;
        };
        return new Response(
          JSON.stringify({
            message: {
              id: "msg-server-1",
              roomId: "room-m",
              seq: 10,
              clientMsgId: meta.clientMsgId,
              senderKind: "user",
              senderId: "user-a",
              msgType: "text",
              body: { text: "from phone" },
              replyToSeq: null,
              mentions: [],
              attachments: [
                {
                  id: "att-server-1",
                  name: "original.png",
                  mimeType: "image/png",
                  sizeBytes: originalBytes.byteLength,
                  hasThumbnail: true,
                  width: 1600,
                  height: 1200,
                },
              ],
              createdAt: "2026-12-22T00:00:10.000Z",
            },
            tasks: [],
            approvals: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ rooms: [] }), { status: 200 });
    }) as typeof fetch;

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    applyClubHubSessionForTest(
      makeClubAccountSession({
        token: "tok-1",
        user: {
          id: "user-a",
          name: "Alice",
          account: "alice",
          createdAt: "2026-12-22T00:00:00.000Z",
        },
      }),
    );
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.receive({
      type: "sync.delta",
      metadataCursor: "1:0:",
      hasMore: false,
      actors: { users: [], agents: [] },
      rooms: [
        makeHubRoom({
          id: "room-m",
          name: "Mobile Photos",
          ownerUserId: "user-a",
          lastSeq: 1,
          createdAt: "2026-12-22T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:00.000Z",
        }),
      ],
      members: [],
      messages: [],
      reactions: [],
      approvals: [],
    });

    const optimistic = await enqueueClubHubAttachmentMessage({
      roomId: "room-m",
      text: "from phone",
      files: [
        {
          name: "original.png",
          mimeType: "image/png",
          sizeBytes: originalBytes.byteLength,
          uri: sourceUri,
        },
      ],
    });

    const localId = optimistic.attachments![0]!.id;
    expect(
      mobileRoomImageCache.getUri(mobileRoomImageCacheKey("room-m", localId, "original")),
    ).not.toBeNull();

    // First attempt fails -> retained as failed with local preview intact.
    await vi.waitFor(() => {
      const msg = getClubHubRoomSnapshotForTest("room-m")?.messages.find(
        (m) => m.clientMsgId === optimistic.clientMsgId,
      );
      expect(msg?.state).toBe("failed");
    });
    expect(
      mobileRoomImageCache.getUri(mobileRoomImageCacheKey("room-m", localId, "original")),
    ).not.toBeNull();

    // Retry reuses the same clientMsgId, sends thumbnail-0 and original width/height.
    await retryClubHubMessage("room-m", optimistic.clientMsgId!);
    await vi.waitFor(() => {
      const msg = getClubHubRoomSnapshotForTest("room-m")?.messages.find(
        (m) => m.id === "msg-server-1",
      );
      expect(msg?.state).toBe("committed");
    });

    expect(capturedForms).toHaveLength(2);
    const meta1 = JSON.parse(String(capturedForms[0]!.get("message")));
    const meta2 = JSON.parse(String(capturedForms[1]!.get("message")));
    expect(meta1.clientMsgId).toBe(optimistic.clientMsgId);
    expect(meta2.clientMsgId).toBe(optimistic.clientMsgId);
    expect(meta2.files[0]).toMatchObject({
      name: "original.png",
      mimeType: "image/png",
      width: 1600,
      height: 1200,
    });
    expect(capturedForms[1]!.get("thumbnail-0")).not.toBeNull();

    const committedMsg = getClubHubRoomSnapshotForTest("room-m")?.messages.find(
      (m) => m.id === "msg-server-1",
    );
    expect(committedMsg?.attachments?.[0]).toMatchObject({
      id: "att-server-1",
      hasThumbnail: true,
    });
    // Committed image & thumbnail are seeded in local cache so sender avoids re-downloading.
    expect(
      mobileRoomImageCache.getUri(mobileRoomImageCacheKey("room-m", "att-server-1", "original")),
    ).not.toBeNull();
    expect(
      mobileRoomImageCache.getUri(mobileRoomImageCacheKey("room-m", "att-server-1", "thumbnail")),
    ).not.toBeNull();

    // Discarding a failed upload removes the optimistic message and clears local preview cache.
    globalThis.fetch = vi.fn(async () => new Response("err", { status: 503 })) as typeof fetch;
    const doomed = await enqueueClubHubAttachmentMessage({
      roomId: "room-m",
      text: "cancel me",
      files: [
        {
          name: "original.png",
          mimeType: "image/png",
          sizeBytes: originalBytes.byteLength,
          uri: sourceUri,
        },
      ],
    });
    const doomedLocalId = doomed.attachments![0]!.id;
    await vi.waitFor(() => {
      const msg = getClubHubRoomSnapshotForTest("room-m")?.messages.find(
        (m) => m.clientMsgId === doomed.clientMsgId,
      );
      expect(msg?.state).toBe("failed");
    });
    await discardClubHubMessage("room-m", doomed.clientMsgId!);
    expect(
      getClubHubRoomSnapshotForTest("room-m")?.messages.some(
        (m) => m.clientMsgId === doomed.clientMsgId,
      ),
    ).toBe(false);
    expect(
      mobileRoomImageCache.getUri(mobileRoomImageCacheKey("room-m", doomedLocalId, "original")),
    ).toBeNull();
    const lost = await enqueueClubHubAttachmentMessage({
      roomId: "room-m",
      text: "lost response",
      files: [
        {
          name: "original.png",
          mimeType: "image/png",
          sizeBytes: originalBytes.byteLength,
          uri: sourceUri,
        },
      ],
    });
    await vi.waitFor(() =>
      expect(
        getClubHubRoomSnapshotForTest("room-m")?.messages.find((item) => item.id === lost.id)
          ?.state,
      ).toBe("failed"),
    );
    const localKey = mobileRoomImageCacheKey("room-m", lost.attachments![0]!.id, "original");
    const sync = (senderId: string, seq: number) =>
      ws.receive({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [],
        members: [],
        reactions: [],
        approvals: [],
        messages: [
          {
            ...lost,
            id: "confirmed-" + seq,
            seq,
            senderId,
            attachments: [
              {
                id: "att-" + seq,
                name: "original.png",
                mimeType: "image/png",
                sizeBytes: originalBytes.byteLength,
              },
            ],
          },
        ],
      });
    sync("another-user", 11);
    expect(mobileRoomImageCache.getUri(localKey)).not.toBeNull();
    sync("user-a", 12);
    await vi.waitFor(() => expect(mobileRoomImageCache.getUri(localKey)).toBeNull());
    expect(
      getClubHubRoomSnapshotForTest("room-m")
        ?.messages.filter((item) => item.clientMsgId === lost.clientMsgId)
        .map((item) => item.seq),
    ).toEqual([11, 12]);

    const preparing = enqueueClubHubAttachmentMessage({
      roomId: "room-m",
      text: "old account",
      files: [
        {
          name: "original.png",
          mimeType: "image/png",
          sizeBytes: originalBytes.byteLength,
          uri: sourceUri,
        },
      ],
    });
    applyClubHubSessionForTest(null);
    await expect(preparing).rejects.toThrow();
    expect(getClubHubRoomSnapshotForTest("room-m")).toBeNull();
  });
});
