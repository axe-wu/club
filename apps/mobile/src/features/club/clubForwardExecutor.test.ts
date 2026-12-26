import { EnvironmentId, HUB_MESSAGE_MAX_ATTACHMENT_BYTES } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { executeMobileClubForward } from "./clubForwardExecutor";

const { mockSendHubAttachmentBytesMessage, mockSendHubMessage } = vi.hoisted(() => ({
  mockSendHubAttachmentBytesMessage: vi.fn(async () => {}),
  mockSendHubMessage: vi.fn(async () => {}),
}));

vi.mock("../../lib/uuid", () => ({ uuidv4: () => "fixture" }));
vi.mock("./clubHubClient", () => ({
  sendClubHubAttachmentBytesMessage: mockSendHubAttachmentBytesMessage,
  sendClubHubMessage: mockSendHubMessage,
}));

function agentForward() {
  const environmentId = EnvironmentId.make("test");
  const target = { kind: "own_agent", environmentId, agentId: "agent", name: "test" } as const;
  const attachments = ["one", "two", "three"].map((name) => ({
    source: "hub" as const,
    roomId: "room",
    attachmentId: name,
    name,
    mimeType: "text/plain",
  }));
  return {
    targets: [target],
    note: "",
    failureMessage: "failed",
    payload: {
      kind: "messages",
      mode: "single",
      messages: [{ id: "m", senderName: "me", text: "original", attachments }],
    } as const,
    assertOwner: vi.fn(() => {}),
    authorizeAgent: vi.fn(() => {}),
    readCopy: vi.fn(async () => new Uint8Array([1])),
    uploadCopy: vi.fn(async (env: EnvironmentId, file: { name: string }) => ({
      type: "file" as const,
      id: env + "-" + file.name,
      name: file.name,
      mimeType: "text/plain",
      sizeBytes: 1,
    })),
    deliverMessageToAgent: vi.fn(async () => {}),
  };
}

it("forwards readable files and discloses missing copies to the destination", async () => {
  const args = agentForward();
  args.readCopy.mockRejectedValueOnce(new Error("offline"));
  args.uploadCopy.mockRejectedValueOnce(new Error("full"));
  const result = await executeMobileClubForward(args);
  expect(result.failed).toHaveLength(0);
  expect(args.deliverMessageToAgent).toHaveBeenCalledWith(
    "test",
    "agent",
    expect.stringMatching(/original[\s\S]*one, two/),
    [expect.objectContaining({ name: "three" })],
  );
});

it("checks permission before uploading and stops after an account change", async () => {
  const denied = agentForward();
  denied.authorizeAgent.mockImplementation(() => {
    throw new Error("denied");
  });
  expect((await executeMobileClubForward(denied)).failed).toHaveLength(1);
  expect(denied.uploadCopy).not.toHaveBeenCalled();
  expect(denied.deliverMessageToAgent).not.toHaveBeenCalled();
  const switched = agentForward();
  switched.uploadCopy.mockImplementationOnce(async () => {
    switched.assertOwner.mockImplementation(() => {
      throw new Error("switched");
    });
    throw new Error("cancelled");
  });
  expect((await executeMobileClubForward(switched)).failed).toHaveLength(1);
  expect(switched.uploadCopy).toHaveBeenCalledTimes(1);
  expect(switched.deliverMessageToAgent).not.toHaveBeenCalled();
});

it("drops oversized attachments when forwarding to a Hub room and notes them in the body", async () => {
  mockSendHubAttachmentBytesMessage.mockClear();
  mockSendHubMessage.mockClear();
  const args = agentForward();
  args.readCopy
    .mockResolvedValueOnce(new Uint8Array(HUB_MESSAGE_MAX_ATTACHMENT_BYTES + 1))
    .mockResolvedValueOnce(new Uint8Array([9, 8]))
    .mockResolvedValueOnce(new Uint8Array(0));
  const result = await executeMobileClubForward({
    ...args,
    targets: [{ kind: "room", roomId: "grp-1", roomKind: "group", name: "Group" }],
  });
  expect(result.failed).toHaveLength(0);
  expect(mockSendHubAttachmentBytesMessage).toHaveBeenCalledWith({
    roomId: "grp-1",
    clientMsgId: "fixture",
    text: expect.stringContaining("[Attachments not transferred: three, one]"),
    files: [{ name: "two", mimeType: "text/plain", bytes: new Uint8Array([9, 8]) }],
  });
});
