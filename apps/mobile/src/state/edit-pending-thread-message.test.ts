import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { QueuedThreadMessage } from "./thread-outbox-model";

const state = vi.hoisted(() => ({
  dispatching: {} as Record<string, true>,
  held: {} as Record<string, true>,
  shells: [] as Array<Record<string, unknown>>,
  serverConfigs: new Map<string, Record<string, unknown>>(),
  draft: {
    text: "Existing draft",
    attachments: [] as { id: string }[],
    clubRecipients: undefined as ReadonlyArray<string> | undefined,
  },
  afterMergeHook: null as (() => void) | null,
  lastRollback: null as { snapshot: unknown; merged: unknown } | null,
  confirm: vi.fn(async () => true),
  remove: vi.fn(async () => true),
  flush: vi.fn(async () => {}),
}));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: string) =>
      atom === "dispatching"
        ? state.dispatching
        : atom === "editing"
          ? state.held
          : atom === "shells"
            ? state.shells
            : state.serverConfigs,
  },
}));
vi.mock("./server", () => ({
  environmentServerConfigsAtom: "serverConfigs",
}));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellsAtom: "shells" },
}));
vi.mock("./use-thread-outbox", () => ({
  dispatchingQueuedMessageIdsAtom: "dispatching",
  editingQueuedMessageIdsAtom: "editing",
  holdEditingQueuedMessage: (id: string) => {
    state.held[id] = true;
  },
  releaseEditingQueuedMessage: (id: string) => {
    delete state.held[id];
  },
}));
vi.mock("./thread-outbox", () => ({
  confirmThreadOutboxMessageQueued: state.confirm,
  threadOutboxRevision: () => 1,
}));
vi.mock("./thread-outbox-removal", () => ({ removeThreadOutboxMessage: state.remove }));
vi.mock("./use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  getComposerDraftSnapshot: () => state.draft,
  mergeComposerDraftContent: async (
    _key: string,
    message: QueuedThreadMessage,
    options?: { readonly onMerged?: (merged: typeof state.draft) => void },
  ) => {
    state.draft = {
      text: `${state.draft.text}\n\n${message.text}`,
      attachments: [...state.draft.attachments, ...message.attachments],
      clubRecipients: message.clubRecipients,
    };
    options?.onMerged?.(state.draft);
    state.afterMergeHook?.();
  },
  updateComposerDraftSettings: () => {},
  flushComposerDrafts: state.flush,
  undoComposerDraftMerge: async (
    _key: string,
    snapshot: typeof state.draft,
    merged: typeof state.draft,
  ) => {
    state.lastRollback = { snapshot, merged };
    const snapshotIds = new Set(snapshot.clubRecipients ?? []);
    const mergedOnlyIds = new Set(
      (merged.clubRecipients ?? []).filter((id) => !snapshotIds.has(id)),
    );
    const preserved = state.draft.clubRecipients?.filter((id) => !mergedOnlyIds.has(id));
    state.draft = {
      ...snapshot,
      clubRecipients: preserved && preserved.length > 0 ? preserved : undefined,
    };
  },
}));
import { editPendingThreadMessage } from "./edit-pending-thread-message";

const message: QueuedThreadMessage = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("message"),
  commandId: CommandId.make("command"),
  text: "Queued task",
  createdAt: "2026-09-06T10:00:00.000Z",
  attachments: [
    {
      id: "file",
      type: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      fileUri: "file:///notes.txt",
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  state.dispatching = {};
  state.held = {};
  state.shells = [];
  state.serverConfigs = new Map();
  state.draft = { text: "Existing draft", attachments: [], clubRecipients: undefined };
  state.afterMergeHook = null;
  state.lastRollback = null;
  state.confirm.mockResolvedValue(true);
  state.remove.mockResolvedValue(true);
  state.flush.mockResolvedValue(undefined);
});
describe("editing a pending message", () => {
  it("locks delivery and persists text and attachments before removing the queued copy", async () => {
    state.confirm.mockImplementationOnce(async () => {
      expect(state.held[message.messageId]).toBe(true);
      return true;
    });
    state.remove.mockImplementationOnce(async () => {
      expect(state.flush).toHaveBeenCalled();
      expect(state.draft.text).toBe("Existing draft\n\nQueued task");
      expect(state.draft.attachments).toEqual(message.attachments);
      return true;
    });
    expect(await editPendingThreadMessage(message)).toBe(true);
    expect(state.held).toEqual({});
  });
  it("does not reclaim a message already being dispatched", async () => {
    state.dispatching = { [message.messageId]: true };
    expect(await editPendingThreadMessage(message)).toBe(false);
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Existing draft");
  });
  it("rolls back the draft if removing the queued message fails", async () => {
    state.remove.mockRejectedValueOnce(new Error("disk error"));
    await expect(editPendingThreadMessage(message)).rejects.toThrow("disk error");
    expect(state.draft).toEqual({ text: "Existing draft", attachments: [] });
    expect(state.held).toEqual({});
  });
  it("rolls back when a newer queue revision wins", async () => {
    state.remove.mockResolvedValueOnce(false);
    expect(await editPendingThreadMessage(message)).toBe(false);
    expect(state.draft.text).toBe("Existing draft");
  });
  it("keeps only residual clubRecipients on active Club tasks and drops them on DMs", async () => {
    const configuredModel = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    };
    state.serverConfigs.set("env", {
      settings: {
        clubAgents: {
          "agent-p": { name: "小P", modelSelection: null },
          "agent-dup-1": { name: "同名", modelSelection: configuredModel },
          "agent-dup-2": { name: "同名", modelSelection: configuredModel },
          "agent-unconfigured": { name: "小P", modelSelection: null },
        },
      },
    });
    state.shells = [
      {
        environmentId: "env",
        id: "thread",
        archivedAt: null,
        deletedAt: null,
        club: { kind: "task", agentId: "agent-p" },
      },
    ];
    expect(
      await editPendingThreadMessage({
        ...message,
        text: "@小P 检查一下",
        clubRecipients: ["agent-p", "agent-dup-2", "agent-unconfigured"],
      }),
    ).toBe(true);
    expect(state.draft.clubRecipients).toEqual(["agent-dup-2"]);

    state.draft = { text: "Existing draft", attachments: [], clubRecipients: undefined };
    state.shells = [
      {
        environmentId: "env",
        id: "thread",
        archivedAt: null,
        deletedAt: null,
        club: { kind: "dm", agentId: "agent-p" },
      },
    ];
    expect(
      await editPendingThreadMessage({
        ...message,
        text: "@小P 私聊",
        clubRecipients: ["agent-p"],
      }),
    ).toBe(true);
    expect(state.draft.clubRecipients).toBeUndefined();

    // 缺少服务端配置时不盲目恢复全部 ID。
    state.draft = { text: "Existing draft", attachments: [], clubRecipients: undefined };
    state.serverConfigs.clear();
    state.shells = [
      {
        environmentId: "env",
        id: "thread",
        archivedAt: null,
        deletedAt: null,
        club: { kind: "task", agentId: "agent-p" },
      },
    ];
    expect(
      await editPendingThreadMessage({
        ...message,
        text: "无配置恢复",
        clubRecipients: ["agent-p"],
      }),
    ).toBe(true);
    expect(state.draft.clubRecipients).toBeUndefined();
  });

  it("preserves recipients picked concurrently during merge disk write when rollback runs", async () => {
    const configuredModel = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    };
    state.serverConfigs.set("env", {
      settings: {
        clubAgents: {
          "agent-merged": { name: "同名", modelSelection: null },
          "agent-dup": { name: "同名", modelSelection: configuredModel },
          "agent-user": { name: "新选", modelSelection: configuredModel },
        },
      },
    });
    state.shells = [
      {
        environmentId: "env",
        id: "thread",
        archivedAt: null,
        deletedAt: null,
        club: { kind: "task", agentId: "agent-merged" },
      },
    ];
    state.afterMergeHook = () => {
      state.draft = {
        ...state.draft,
        clubRecipients: [...(state.draft.clubRecipients ?? []), "agent-user"],
      };
    };
    state.remove.mockResolvedValueOnce(false);

    expect(
      await editPendingThreadMessage({
        ...message,
        text: "待发消息",
        clubRecipients: ["agent-merged"],
      }),
    ).toBe(false);
    expect(state.draft.clubRecipients).toEqual(["agent-user"]);
  });
});
