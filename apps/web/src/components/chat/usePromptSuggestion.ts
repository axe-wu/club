import type { EnvironmentId, OrchestrationV2Run, RunId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import {
  useHasActiveClubTaskParticipant,
  useHasPendingClubTaskParticipant,
  useQuietThreadShell,
  useServerConfigs,
} from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/thread-activity-announcement";

// Dismissed suggestions, keyed by environment and run, shared by every mounted composer and kept
// across remounts. Run ids derive from thread ids, which can repeat across environments.
let dismissedKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readDismissed = () => dismissedKeys;
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;

function markDismissed(environmentId: EnvironmentId, runId: RunId) {
  const key = dismissKey(environmentId, runId);
  if (dismissedKeys.has(key)) return;
  dismissedKeys = new Set(dismissedKeys).add(key);
  for (const listener of listeners) listener();
}

/**
 * The suggestion to insert when Tab, Right Arrow, or the hint accepts it. The hint unmounts a
 * render after typing starts, so a late accept must not prepend the suggestion to a draft that
 * has text.
 */
export function promptSuggestionToAccept(suggestion: string | null, draft: string): string | null {
  return draft.length === 0 ? suggestion : null;
}

/**
 * The provider's predicted next prompt, while the run that produced it is the thread's latest
 * completed run (or latest completed Club collaborator reply) and Escape has not dismissed it.
 */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  thread: Thread | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): { readonly suggestion: string | null; readonly dismiss: () => void } {
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = useServerConfigs().get(environmentId)?.settings.promptSuggestionsEnabled === true;
  const hasActiveClubParticipant = useHasActiveClubTaskParticipant(thread);
  const hasPendingClubParticipant = useHasPendingClubTaskParticipant(thread);
  const { data } = useEnvironmentQuery(
    // A local draft has no run, and so no suggestion, until its first send.
    // Local Club tasks may start with collaborator replies before a primary run exists.
    enabled && thread && (thread.latestRun !== null || thread.club?.kind === "task")
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  const sourceParticipantShell = useQuietThreadShell(
    data?.sourceThreadId !== undefined && thread !== undefined && data.sourceThreadId !== thread.id
      ? { environmentId, threadId: data.sourceThreadId }
      : null,
  );
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const offered =
    hasActiveClubParticipant || hasPendingClubParticipant
      ? null
      : offeredPromptSuggestion(data, thread?.latestRun, runs, {
          threadId: thread?.id,
          sourceRun: sourceParticipantShell ? sourceParticipantShell.latestRun : undefined,
        });
  return {
    suggestion:
      offered && !dismissed.has(dismissKey(environmentId, offered.runId)) ? offered.text : null,
    dismiss: () => {
      if (offered === null) return;
      markDismissed(environmentId, offered.runId);
    },
  };
}
