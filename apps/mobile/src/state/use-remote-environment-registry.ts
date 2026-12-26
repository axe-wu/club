import * as Dialog from "../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useSyncExternalStore } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Discovery } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { msg } from "gt-react-native";
import { AsyncResult, Atom } from "effect/reactivity";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { m } from "../i18n/messages";
import { useConnectionController } from "../features/connection/useConnectionController";
import { useRetryEnvironment } from "../features/connection/useRetryEnvironment";
import { environmentPresentations } from "./presentation";
import { useWorkspaceConnectionState, useWorkspaceEnvironments } from "./workspace";
import type { SavedRemoteConnection } from "../lib/connection";
import { appAtomRegistry } from "./atom-registry";
import type { ConnectedEnvironmentSummary, EnvironmentRuntimeState } from "./remote-runtime-types";
import { environmentSession } from "./session";
import { environmentCatalog } from "../connection/catalog";
import {
  createRemoteEnvironmentProjectionAtoms,
  createSavedEnvironmentLabelsAtom,
} from "./remote-environment-projections";
import { serverEnvironment } from "./server";
import { relayEnvironmentDiscovery } from "./relay";
import { connectPairingUrl as connectPairingUrlCommand } from "../connection/onboarding";

const RELAY_REMOVAL_ACCOUNT_NOTE: Record<Discovery.RelayEnvironmentRegistration, string> = {
  registered: msg(
    "It stays on your {connect} account and keeps its host space. Deregister it under {account} → {connect} to free it.",
    { connect: "T3 Connect", account: "T3 Account" },
  ),
  unregistered: msg("It's no longer on your {connect} account.", { connect: "T3 Connect" }),
  unknown: msg(
    "This doesn't change your {connect} account. To deregister it there, use {account} → {connect}.",
    { connect: "T3 Connect", account: "T3 Account" },
  ),
};

const pendingConnectionErrorAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:pending-connection-error"),
);

export function setPendingConnectionError(message: string | null): void {
  appAtomRegistry.set(pendingConnectionErrorAtom, message);
}

export interface PairingOutcome {
  readonly ok: boolean;
  /** Shown beside the pairing form; null when the failure got its own dialog. */
  readonly error: string | null;
}

interface PairingConfirmation {
  readonly code: string;
  readonly computerName: string | undefined;
  readonly dismiss: () => void;
}
const requests = new Set<PairingConfirmation>();
const requestListeners = new Set<() => void>();
function subscribePairing(listener: () => void) {
  requestListeners.add(listener);
  return () => {
    requestListeners.delete(listener);
  };
}
export function usePairingConfirmation() {
  return useSyncExternalStore(subscribePairing, () => requests.values().next().value ?? null);
}

/** Pairs with the environment behind a pairing link and saves it. */
export async function pairEnvironment(
  pairingUrl: string,
  expectedEnvironmentId?: EnvironmentId,
  options?: {
    readonly clubHubRelay?: boolean;
    readonly computerName?: string | undefined;
    readonly isCurrent?: () => boolean;
  },
): Promise<PairingOutcome> {
  const exchange = () =>
    runAtomCommand(
      appAtomRegistry,
      connectPairingUrlCommand,
      {
        pairingUrl,
        ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }),
        ...(options?.clubHubRelay === true ? { clubHubRelay: true } : {}),
      },
      { reportFailure: false },
    );
  let pending: PairingConfirmation | undefined;
  const dismiss = () => {
    if (pending && requests.delete(pending)) for (const listener of requestListeners) listener();
  };
  const deadline = Date.now() + 120_000;
  const attempt = async () => {
    for (;;) {
      const result = await exchange();
      if (AsyncResult.isSuccess(result)) return null;
      const failure = Cause.squash(result.cause);
      if (
        typeof failure !== "object" ||
        !failure ||
        !("reason" in failure) ||
        failure.reason !== "approval-pending" ||
        !("verificationCode" in failure) ||
        typeof failure.verificationCode !== "string" ||
        Date.now() >= deadline
      )
        return failure;
      if (options?.isCurrent?.() === false) return failure;
      if (!pending) {
        pending = { code: failure.verificationCode, computerName: options?.computerName, dismiss };
        requests.add(pending);
        for (const listener of requestListeners) listener();
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 1800));
      if (options?.isCurrent?.() === false) return failure;
    }
  };
  const error = await attempt().finally(dismiss);
  if (error === null) return { ok: true, error: null };
  const message = errorDisplayMessage(error, m) ?? m(msg("Failed to pair with the environment."));
  if (
    error !== null &&
    typeof error === "object" &&
    "reason" in error &&
    error.reason === "unsupported"
  ) {
    Dialog.alert(m(msg("Client not supported")), message);
    return { ok: false, error: null };
  }
  return { ok: false, error: message };
}

const remoteEnvironmentProjections = createRemoteEnvironmentProjectionAtoms({
  presentationAtom: environmentPresentations.presentationAtom,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
  serverConfigAtom: serverEnvironment.configValueAtom,
});

export const environmentConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(remoteEnvironmentProjections.runtimeStateAtom(environmentId))?.connectionState ===
      "connected",
  ).pipe(Atom.withLabel(`mobile:environment-connected:${environmentId}`)),
);

const EMPTY_SAVED_CONNECTION_ATOM = Atom.make<SavedRemoteConnection | null>(null).pipe(
  Atom.withLabel("mobile:saved-connection:empty"),
);

const EMPTY_RUNTIME_STATE_ATOM = Atom.make<EnvironmentRuntimeState | null>(null).pipe(
  Atom.withLabel("mobile:environment-runtime-state:empty"),
);

export const savedEnvironmentLabelsAtom = createSavedEnvironmentLabelsAtom(
  environmentCatalog.catalogValueAtom,
);

export function useSavedEnvironmentLabels(): ReadonlyMap<EnvironmentId, string> {
  return useAtomValue(savedEnvironmentLabelsAtom);
}

export const savedConnectionsByIdAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  return Object.fromEntries(
    [...catalog.entries.keys()].flatMap((environmentId) => {
      const connection = get(remoteEnvironmentProjections.savedConnectionAtom(environmentId));
      return connection === null ? [] : [[environmentId, connection]];
    }),
  ) as Record<EnvironmentId, SavedRemoteConnection>;
}).pipe(Atom.withLabel("mobile:saved-connections-by-id"));

export function useSavedRemoteConnections() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const savedConnectionsById = useAtomValue(savedConnectionsByIdAtom);

  return {
    isLoadingSavedConnection: !catalog.isReady,
    savedConnectionsById,
  };
}

export function useSavedRemoteConnection(
  environmentId: EnvironmentId | null,
): SavedRemoteConnection | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_SAVED_CONNECTION_ATOM
      : remoteEnvironmentProjections.savedConnectionAtom(environmentId),
  );
}

export function useRemoteEnvironmentRuntime(
  environmentId: EnvironmentId | null,
): EnvironmentRuntimeState | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_RUNTIME_STATE_ATOM
      : remoteEnvironmentProjections.runtimeStateAtom(environmentId),
  );
}

export function useRemoteConnectionStatus() {
  const state = useWorkspaceConnectionState();
  const connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary> =
    useWorkspaceEnvironments();
  const pendingConnectionError = useAtomValue(pendingConnectionErrorAtom);

  return {
    connectedEnvironments,
    connectionState: state.connectionState,
    connectionError: pendingConnectionError ?? state.connectionError,
  };
}

export function useRemoteConnections() {
  const controller = useConnectionController();

  const { connectedEnvironments, connectionError, connectionState } = useRemoteConnectionStatus();

  const onReconnectEnvironment = useRetryEnvironment();
  const onSetEnvironmentEnabled = (environmentId: EnvironmentId, enabled: boolean) =>
    controller.setEnvironmentEnabled(environmentId, enabled);
  const onUpdateEnvironment = (environmentId: EnvironmentId, label: string) =>
    controller.updateEnvironment(environmentId, label);

  const onRemoveEnvironmentPress = (environmentId: EnvironmentId) => {
    const environment = connectedEnvironments.find(
      (candidate) => candidate.environmentId === environmentId,
    );
    if (!environment) {
      return;
    }
    const remove = {
      text: m(msg("Remove")),
      style: "destructive",
      onPress: () => {
        void controller.removeEnvironment(environmentId);
      },
    } as const;
    if (environment.isRelayManaged) {
      const registration = Discovery.relayEnvironmentRegistration(
        appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom),
        environmentId,
      );
      const cancel = { text: m(msg("Cancel")), style: "cancel" } as const;
      Dialog.alert(
        m(msg("Remove from this device?")),
        `${m(
          msg("Forget {name} and its cached threads on this device.", {
            name: environment.environmentLabel,
          }),
        )}\n\n${m(RELAY_REMOVAL_ACCOUNT_NOTE[registration])}`,
        [cancel, remove],
      );
      return;
    }
    Dialog.alert(
      m(msg("Remove from this device?")),
      m(
        msg(
          "Forget {name} and its cached threads on this device. Switch it off instead to keep it saved.",
          { name: environment.environmentLabel },
        ),
      ),
      [{ text: m(msg("Cancel")), style: "cancel" }, remove],
    );
  };

  return {
    connectionState,
    connectionError,
    connectedEnvironments,
    connectedEnvironmentCount: connectedEnvironments.length,

    onReconnectEnvironment,
    onSetEnvironmentEnabled,
    onUpdateEnvironment,
    onRemoveEnvironmentPress,
  };
}
