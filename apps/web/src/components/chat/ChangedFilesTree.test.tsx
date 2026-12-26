import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { pendingClubTaskDeliverable, useClubTaskTabStore } from "../../club/clubTaskTabStore";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../../diffPanelStore";
import { selectActiveRightPanel, useRightPanelStore } from "../../rightPanelStore";
import { ChangedFilesCard } from "./ChangedFilesTree";
import { dispatchOpenTurnDiff } from "./useRightPanelActions";

vi.mock("@legendapp/list/react", () => ({
  useSyncLayout: () => () => {},
}));

vi.mock("./PierreEntryIcon", () => ({
  PierreEntryIcon: () => null,
}));

const envId = EnvironmentId.make("env-1");
const threadRef = scopeThreadRef(envId, ThreadId.make("thread-dm-1"));
const runId = RunId.make("run-1");

const sampleFiles = [
  {
    path: "apps/web/src/club/ClubSessionPanel.tsx",
    kind: "modified",
    additions: 12,
    deletions: 4,
  },
  {
    path: "apps/web/src/components/chat/ChangedFilesTree.tsx",
    kind: "modified",
    additions: 20,
    deletions: 8,
  },
] as const;

const sampleTotals = { count: 2, additions: 32, deletions: 12 };

beforeAll(() => {
  initializeGT({ defaultLocale: "en", locales: ["en"], loadTranslations: async () => ({}) });
});

beforeEach(() => {
  useDiffPanelStore.setState({ byThreadKey: {}, branchBaseRefByThreadKey: {} });
  useRightPanelStore.setState({ byThreadKey: {} });
  useClubTaskTabStore.setState({ byThreadKey: {} });
});

describe("ChangedFilesCard collapsed/expanded state", () => {
  it("renders collapsed without mounting file rows by default, and renders concrete file rows when expanded", () => {
    const collapsedHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <ChangedFilesCard
          runId={runId}
          files={sampleFiles}
          totals={sampleTotals}
          expanded={false}
          resolvedTheme="light"
          onToggleExpanded={() => {}}
          onOpenTurnDiff={() => {}}
        />
      </GTProvider>,
    );
    expect(collapsedHtml).toContain('data-changed-files-state="collapsed"');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain("data-changed-file-row=");

    const expandedHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <ChangedFilesCard
          runId={runId}
          files={sampleFiles}
          totals={sampleTotals}
          expanded
          resolvedTheme="light"
          onToggleExpanded={() => {}}
          onOpenTurnDiff={() => {}}
        />
      </GTProvider>,
    );
    expect(expandedHtml).toContain('data-changed-files-state="tree"');
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain(
      'data-changed-file-row="apps/web/src/club/ClubSessionPanel.tsx"',
    );
    expect(expandedHtml).toContain(
      'data-changed-file-row="apps/web/src/components/chat/ChangedFilesTree.tsx"',
    );
  });
});

describe("dispatchOpenTurnDiff", () => {
  it("routes Club DM turn and file clicks to the Club diff host without touching the hidden T3 right panel", () => {
    const openedRefs: Array<typeof threadRef> = [];

    dispatchOpenTurnDiff({
      threadRef,
      runId,
      filePath: sampleFiles[1].path,
      onOpenDiffHost: (ref) => openedRefs.push(ref),
    });

    expect(openedRefs).toEqual([threadRef]);
    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, threadRef),
    ).toEqual({
      kind: "turn",
      turnId: runId,
      filePath: sampleFiles[1].path,
      revealRequestId: 1,
    });
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef)).toBeNull();
  });

  it("keeps standalone T3 mode opening the right panel diff surface and tracks filePath reveal requests", () => {
    dispatchOpenTurnDiff({
      threadRef,
      runId,
      filePath: sampleFiles[0].path,
    });

    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, threadRef),
    ).toEqual({
      kind: "turn",
      turnId: runId,
      filePath: sampleFiles[0].path,
      revealRequestId: 1,
    });
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef)).toBe(
      "diff",
    );
  });

  it("opens Club task deliverables directly on the diff subview and clears pending deliverable on conversation return", () => {
    useDiffPanelStore.getState().selectTurn(threadRef, runId, sampleFiles[0].path);
    useClubTaskTabStore.getState().openDeliverable(threadRef, { type: "diff" });

    expect(pendingClubTaskDeliverable(threadRef)).toEqual({ type: "diff" });
    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, threadRef),
    ).toMatchObject({
      kind: "turn",
      turnId: runId,
      filePath: sampleFiles[0].path,
    });

    useClubTaskTabStore.getState().setTab(threadRef, "conversation");
    expect(pendingClubTaskDeliverable(threadRef)).toBeNull();
  });
});
