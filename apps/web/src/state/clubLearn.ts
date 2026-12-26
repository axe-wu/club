import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";

const agentMemoryRevisions = new Map<string, number>();
const agentMemoryListeners = new Set<() => void>();

export function notifyAgentMemoryChanged(environmentId: string, agentId: string): void {
  const key = `${environmentId}:${agentId}`;
  agentMemoryRevisions.set(key, (agentMemoryRevisions.get(key) ?? 0) + 1);
  for (const listener of agentMemoryListeners) listener();
}

export function useAgentMemoryRevision(environmentId: string, agentId: string): number {
  const key = `${environmentId}:${agentId}`;
  return useSyncExternalStore(
    (listener) => {
      agentMemoryListeners.add(listener);
      return () => {
        agentMemoryListeners.delete(listener);
      };
    },
    () => agentMemoryRevisions.get(key) ?? 0,
    () => 0,
  );
}

export const clubLearnEnvironment = {
  getAgentMemory: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-memory:get-agent",
    tag: WS_METHODS.clubGetAgentMemory,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input.agentId]),
    },
  }),
  putAgentMemory: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-memory:put-agent",
    tag: WS_METHODS.clubPutAgentMemory,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input.agentId]),
    },
  }),
  answerRequest: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-learn:answer-request",
    tag: WS_METHODS.clubAnswerLearnRequest,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, input.threadId, input.turnItemId]),
    },
  }),
  answerConfirmRequest: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-confirm:answer-request",
    tag: WS_METHODS.clubAnswerConfirmRequest,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, input.threadId, input.turnItemId]),
    },
  }),
  getMemoryDreamStatus: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-memory:get-dream-status",
    tag: WS_METHODS.clubGetMemoryDreamStatus,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId }) => environmentId,
    },
  }),
  runMemoryDream: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-memory:run-dream",
    tag: WS_METHODS.clubRunMemoryDream,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId }) => environmentId,
    },
  }),
};
