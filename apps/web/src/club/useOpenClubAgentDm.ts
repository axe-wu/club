import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ThreadId,
  type ClubAgent,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { useScratchProject } from "../hooks/useScratchProject";
import { m } from "../i18n/messages";
import { readThreadShell, readThreadShells, waitForThreadShell } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { clubAgentHasWorkspace } from "./clubAgentWorkspace";

const openingClubAgentDmCounts = new Map<string, number>();
const openingClubAgentDmListeners = new Set<() => void>();

function notifyOpeningClubAgentDm() {
  for (const listener of openingClubAgentDmListeners) listener();
}

export function retainOpeningClubAgentDm(ref: ScopedThreadRef): () => void {
  const key = scopedThreadKey(ref);
  openingClubAgentDmCounts.set(key, (openingClubAgentDmCounts.get(key) ?? 0) + 1);
  notifyOpeningClubAgentDm();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (openingClubAgentDmCounts.get(key) ?? 1) - 1;
    if (next <= 0) openingClubAgentDmCounts.delete(key);
    else openingClubAgentDmCounts.set(key, next);
    notifyOpeningClubAgentDm();
  };
}

export function useOpeningClubAgentDm(ref: ScopedThreadRef | null): boolean {
  const key = ref ? scopedThreadKey(ref) : null;
  return useSyncExternalStore(
    (listener) => {
      openingClubAgentDmListeners.add(listener);
      return () => {
        openingClubAgentDmListeners.delete(listener);
      };
    },
    () => (key ? (openingClubAgentDmCounts.get(key) ?? 0) > 0 : false),
    () => false,
  );
}

export function useOpenClubAgentDm() {
  const navigate = useNavigate();
  const create = useOrchestrationCommand(threadEnvironment.create);
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();

  return async (
    environmentId: EnvironmentId,
    agentId: string,
    agent: ClubAgent,
    { resumeSetup = false, onOpen }: { resumeSetup?: boolean; onOpen?: () => void } = {},
  ) => {
    const ref = scopeThreadRef(environmentId, ThreadId.make(agentId));
    const canonical = readThreadShell(ref);
    const matchesAgent = (thread: NonNullable<typeof canonical>) =>
      thread.environmentId === environmentId &&
      thread.club?.kind === "dm" &&
      thread.club.agentId === agentId &&
      thread.deletedAt === null &&
      thread.linkOrigin === null;
    const existing =
      canonical && matchesAgent(canonical) ? canonical : readThreadShells().find(matchesAgent);
    const open = (threadId: ThreadId) => {
      const threadRef = scopeThreadRef(environmentId, threadId);
      useUiStateStore.getState().restoreClubThread(scopedThreadKey(threadRef));
      onOpen?.();
      return navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    };

    if (existing) {
      await open(existing.id);
      return;
    }
    if (resumeSetup && !canonical && agent.setupStep && agent.setupStep !== "done") {
      await open(ref.threadId);
      return;
    }
    if (canonical) {
      toastManager.add({ type: "error", title: m(msg("Couldn't open the Agent DM")) });
      return;
    }
    const { modelSelection, defaultProjectId } = agent;
    const supportsNoProject = scratchWorkspaceRootFor(environmentId) !== null;
    if (!modelSelection || !clubAgentHasWorkspace(agent, supportsNoProject)) {
      toastManager.add({
        type: "error",
        title:
          defaultProjectId === null && !supportsNoProject
            ? m(
                msg(
                  "This machine doesn't support threads without a project. Set a default project first.",
                ),
              )
            : m(msg("Finish setting up the Agent first")),
      });
      return;
    }

    let projectId = defaultProjectId;
    if (projectId === null) {
      const scratchProject = await openScratchProject(
        environmentId,
        m(msg("Couldn't open the Agent DM without a project")),
      );
      if (!scratchProject) return;
      projectId = scratchProject.id;
    }

    const result = await create({
      environmentId,
      input: {
        threadId: ref.threadId,
        projectId,
        title: agent.name,
        modelSelection,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        club: { kind: "dm", agentId },
      },
    });
    if (result._tag === "Success" && (await waitForThreadShell(ref))) await open(ref.threadId);
  };
}
