import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => null,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../club/ClubOutreachProgress", () => ({
  ClubOutreachProgress: () => null,
}));

import { ClubConfirmRequestCard } from "./ClubRequestCards";

describe("ClubConfirmRequestCard recovery", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  it("keeps failed confirm cards interactive when recovery actions exist and dispatches run_local", async () => {
    const onAnswer = vi.fn().mockResolvedValue(null);
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const projectedItem = {
      visibility: "visible",
      item: {
        type: "club_confirm_request",
        id: "confirm-item-1",
        threadId: "dm-boss",
        confirmStatus: "failed",
        title: "是否克隆项目并在「VPS-1」运行任务？",
        detail: "本机 CPU 85% · 候选机 CPU 10%",
        failure: "目标机器无权访问 Git 仓库",
        actions: [{ id: "run_local", label: "改在本机运行", variant: "primary" }],
      },
    } as unknown as OrchestrationV2ProjectedTurnItem;

    act(() => {
      root.render(
        <ClubConfirmRequestCard
          projectedItem={projectedItem}
          iconColor="#888"
          onAnswer={onAnswer}
        />,
      );
    });

    const button = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "改在本机运行",
    );
    expect(button).toBeDefined();

    await act(async () => {
      button!.click();
    });
    expect(onAnswer).toHaveBeenCalledWith({
      threadId: "dm-boss",
      turnItemId: "confirm-item-1",
      decision: "approve",
      actionId: "run_local",
    });
  });
});
