import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mockCreateRoom, mockSendMessage, mockSendAttachmentMessage } = vi.hoisted(() => ({
  mockCreateRoom: vi.fn(),
  mockSendMessage: vi.fn(),
  mockSendAttachmentMessage: vi.fn(),
}));

vi.mock("./clubHubStore", () => ({
  createClubHubRoom: mockCreateRoom,
  sendClubHubMessage: mockSendMessage,
  sendClubHubAttachmentMessage: mockSendAttachmentMessage,
}));

import { executeClubForward } from "./clubForwardExecutor";

const envId = EnvironmentId.make("env-1");

describe("executeClubForward", () => {
  beforeEach(() => {
    mockCreateRoom.mockReset();
    mockSendMessage.mockReset();
    mockSendAttachmentMessage.mockReset();
  });

  it("isolates agent forwards with <forwarded_context> while sending plain Hub text to human targets", async () => {
    mockCreateRoom.mockResolvedValue({ id: "dm-alice" });
    mockSendAttachmentMessage.mockResolvedValue(undefined);
    const deliverMessageToAgent = vi.fn().mockResolvedValue(undefined);
    const fileBytes = new Uint8Array([1, 2, 3, 4]);

    const result = await executeClubForward({
      payload: {
        kind: "messages",
        sourceRoomId: "group-1",
        sourceTitle: "Product Group",
        mode: "single",
        messages: [
          {
            id: "msg-1",
            senderName: "Bob",
            text: "Please review this spec.",
            attachments: [
              {
                source: "hub",
                roomId: "group-1",
                attachmentId: "att-1",
                name: "spec.pdf",
                mimeType: "application/pdf",
                sizeBytes: 4,
              },
            ],
          },
        ],
      },
      targets: [
        { kind: "user", userId: "user-alice", name: "Alice" },
        { kind: "own_agent", environmentId: envId, agentId: "party", name: "Party" },
      ],
      note: "Take a look",
      packageSkill: vi.fn(),
      deliverSkillToAgent: vi.fn(),
      deliverMessageToAgent,
      loadAttachmentBytes: vi.fn().mockResolvedValue(fileBytes),
    });

    expect(result.failed).toEqual([]);
    expect(result.succeeded).toHaveLength(2);

    const hubCall = mockSendAttachmentMessage.mock.calls[0]?.[0];
    expect(hubCall.roomId).toBe("dm-alice");
    expect(hubCall.text).not.toContain("<forwarded_context");
    expect(hubCall.text).toContain("Please review this spec.");
    expect(hubCall.files).toEqual([
      { name: "spec.pdf", mimeType: "application/pdf", data: fileBytes },
    ]);

    expect(deliverMessageToAgent).toHaveBeenCalledWith({
      environmentId: envId,
      agentId: "party",
      text: expect.stringContaining('<forwarded_context source="Product Group">'),
      files: [{ name: "spec.pdf", mimeType: "application/pdf", data: fileBytes }],
    });
  });
});
