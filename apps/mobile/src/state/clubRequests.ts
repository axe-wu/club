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

const perCard = {
  mode: "singleFlight",
  key: ({
    environmentId,
    input,
  }: {
    readonly environmentId: string;
    readonly input: { readonly threadId: string; readonly turnItemId: string };
  }) => JSON.stringify([environmentId, input.threadId, input.turnItemId]),
} as const;

export const clubRequestsEnvironment = {
  getAgentMemory: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-memory:get-agent",
    tag: WS_METHODS.clubGetAgentMemory,
    concurrency: {
      mode: "singleFlight",
      key: ({
        environmentId,
        input,
      }: {
        readonly environmentId: string;
        readonly input: { readonly agentId: string };
      }) => JSON.stringify([environmentId, input.agentId]),
    },
  }),
  putAgentMemory: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-memory:put-agent",
    tag: WS_METHODS.clubPutAgentMemory,
    concurrency: {
      mode: "singleFlight",
      key: ({
        environmentId,
        input,
      }: {
        readonly environmentId: string;
        readonly input: { readonly agentId: string };
      }) => JSON.stringify([environmentId, input.agentId]),
    },
  }),
  answerConfirmRequest: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-confirm:answer-request",
    tag: WS_METHODS.clubAnswerConfirmRequest,
    concurrency: perCard,
  }),
  answerLearnRequest: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-learn:answer-request",
    tag: WS_METHODS.clubAnswerLearnRequest,
    concurrency: perCard,
  }),
  getMemoryDreamStatus: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-memory:get-dream-status",
    tag: WS_METHODS.clubGetMemoryDreamStatus,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
    },
  }),
  runMemoryDream: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "club-memory:run-dream",
    tag: WS_METHODS.clubRunMemoryDream,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
    },
  }),
};
