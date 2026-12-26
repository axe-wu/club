import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ThreadId, EnvironmentId, ProviderInstanceId, type ClubAgent } from "@t3tools/contracts";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
  useThreadSearch: () => undefined,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(() => ({ context: undefined })),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: () => null,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));

import { setComposerDraftContext } from "../../state/use-composer-drafts";
import { useComposerCommandMenu } from "./use-composer-command-menu";

it("/model clears only its trigger and opens the model picker", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeDraftMessage = vi.fn();
  const onOpenModelPicker = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "fix this /mod",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const model = menu?.items.find((item) => item.id === "cmd:model");
  if (!model) throw new Error("Expected /model in the slash menu");
  await act(async () => menu?.onSelect(model));

  expect(onOpenModelPicker).toHaveBeenCalledOnce();
  expect(onChangeDraftMessage).toHaveBeenCalledWith("fix this ");
  act(() => root.unmount());
});

it("@ menu keeps unconfigured primary agent, filters unconfigured peers, and resolves unique names after filtering", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeDraftMessage = vi.fn();
  const onSelectClubAgent = vi.fn();
  const clubAgents: Readonly<Record<string, ClubAgent>> = {
    "agent-primary": {
      name: "主责",
      description: "",
      avatarUrl: "",
      defaultProjectId: null,
      modelSelection: null,
    },
    "agent-ready": {
      name: "A酱",
      description: "前端",
      avatarUrl: "",
      defaultProjectId: null,
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      },
    },
    "agent-unconfigured": {
      name: "A酱",
      description: "未配置",
      avatarUrl: "",
      defaultProjectId: null,
      modelSelection: null,
    },
  };
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "请 @",
      ownerKey: "draft",
      environmentId: EnvironmentId.make("env-1"),
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker: vi.fn(),
      clubAgents,
      clubPrimaryAgentId: "agent-primary",
      onSelectClubAgent,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const clubItems = (menu?.items ?? []).filter((item) => item.type === "club-agent");
  expect(clubItems.map((item) => item.agentId)).toEqual(["agent-primary", "agent-ready"]);

  const readyItem = clubItems.find((item) => item.agentId === "agent-ready");
  if (!readyItem) throw new Error("Expected configured peer in @ menu");
  expect(readyItem.description).toBe("前端");
  await act(async () => menu?.onSelect(readyItem));

  // 过滤掉未配置的同名同伴后，已配置同伴名字唯一，直接插入纯文本 @A酱 而非走同名兜底。
  expect(onSelectClubAgent).not.toHaveBeenCalled();
  expect(onChangeDraftMessage).toHaveBeenCalledWith("请 @A酱 ");
  act(() => root.unmount());
});

it("keeps the selected task identity when two # matches have the same title", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const environmentId = EnvironmentId.make("env-1");
  const onChangeDraftMessage = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "see #",
      ownerKey: "draft",
      environmentId,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker: vi.fn(),
      findClubTasks: () =>
        [12, 13].map((n) => ({
          id: String(n),
          type: "club-task",
          taskKind: "dm",
          taskCode: "Task #" + n,
          title: "Release",
          label: "Release",
          description: "",
          environmentId,
          threadId: ThreadId.make("thread-" + n),
        })),
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const chosen = menu?.items.find((item) => item.id === "13");
  if (!chosen) throw new Error("Missing task candidate");
  await act(async () => menu?.onSelect(chosen));
  expect(setComposerDraftContext).toHaveBeenCalledWith("draft", {
    version: 1,
    records: [
      expect.objectContaining({
        threadId: "thread-13",
        clubTask: { taskKind: "dm", taskCode: "Task #13" },
      }),
    ],
  });
  act(() => root.unmount());
});
