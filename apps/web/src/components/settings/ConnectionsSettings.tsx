import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m as resolveMessage } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState } from "react";
import { useGT, useMessages } from "gt-react";
import { type EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { SettingsPageContainer, SettingsSearchTarget, SettingsSection } from "./settingsLayout";
import { LocalMachineRow } from "./LocalEnvironmentSetting";
import { useSearchableSetting } from "./settingsSearch";
import { LinkedEnvironmentsSettings } from "./LinkedEnvironmentsSettings";
import { usePeerLinkHosts } from "~/state/peerLinks";
import { LoadBalancingSettings } from "./LoadBalancingSettings";
import { PullRequestRoutingSettings } from "./PullRequestRoutingSettings";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { RemoveT3ConnectEnvironmentDialog } from "../clerk/RemoveT3ConnectEnvironmentDialog";
import { environmentCatalog } from "~/connection/catalog";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironment,
} from "~/state/environments";
import { requestConfirmDialog } from "~/confirmDialog";
import { useAtomCommand } from "../../state/use-atom-command";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentUpdateStatesAtom } from "~/state/server";
import { ServerUpdatesAction, type ServerUpdateTarget } from "../ServerUpdateAction";
import { CloudRemoteEnvironmentRows, SavedBackendListRow } from "./SavedEnvironmentRows";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";
import { PairPhoneDialog } from "./PairPhoneDialog";
import { AddMachineDialog } from "./AddMachineDialog";
import { ClubMachineAgents } from "./ClubAgentSettings";
import { refreshWebClubComputers } from "~/club/webClubComputers";

export function ConnectionsSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const desktopBridge = window.desktopBridge;
  const { environments } = useEnvironments();
  const primaryEnvironment = usePrimaryEnvironment();
  const peerLinkHosts = usePeerLinkHosts();
  const removeEnvironment = useAtomCommand(environmentCatalog.remove, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });
  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  const savedEnvironments = environments.filter(
    (environment) => environment.entry.target._tag !== "PrimaryConnectionTarget",
  );
  const listedEnvironments = savedEnvironments.filter(
    (environment) => !isDesktopLocalConnectionTarget(environment.entry.target),
  );
  const savedUpdateStates = useAtomValue(
    environmentUpdateStatesAtom(
      environmentIdsKey(savedEnvironments.map(({ environmentId }) => environmentId)),
    ),
  );
  const savedServerUpdateStates = savedEnvironments.map((environment, index) => ({
    environment,
    updateStatus: savedUpdateStates[index]!.status,
  }));
  const savedServerUpdateTargets = savedServerUpdateStates.flatMap(
    ({ environment, updateStatus }): ServerUpdateTarget[] => {
      const mismatch = resolveServerConfigVersionMismatch(environment.serverConfig, m);
      const selfUpdate = resolveServerSelfUpdateCapability(environment.serverConfig);
      const desktopAppUpdate = supportsDesktopAppUpdate(environment.serverConfig);
      if (
        !mismatch ||
        updateStatus === "running" ||
        !environment.entry.enabled ||
        environment.connection.phase !== "connected" ||
        isDesktopLocalConnectionTarget(environment.entry.target) ||
        selfUpdate === null ||
        (selfUpdate === "desktop-managed" && !desktopAppUpdate)
      ) {
        return [];
      }
      return [
        {
          environmentId: environment.environmentId,
          serverLabel: environment.label,
          selfUpdate,
          installation: environment.serverConfig?.environment.capabilities.serverInstallation,
          desktopAppUpdate,
          targetVersion: mismatch.clientVersion,
        },
      ];
    },
  );
  const loadBalancingEnvironments = [
    ...(primaryEnvironment ? [primaryEnvironment] : []),
    ...savedEnvironments.filter((environment) => environment.entry.enabled),
  ].filter((environment) => environment.connection.phase !== "unsupported");

  const [addBackendDialogOpen, setAddBackendDialogOpen] = useState(false);
  const [routeTarget, setRouteTarget] = useState<EnvironmentPresentation | null>(null);
  const [savedBackendError, setSavedBackendError] = useState<string | null>(null);
  const [removingSavedEnvironmentId, setRemovingSavedEnvironmentId] =
    useState<EnvironmentId | null>(null);
  // Removing a T3 Connect route preserves account registration; use a separate dialog pointing to
  // deregistration.
  const [pendingT3ConnectRemoval, setPendingT3ConnectRemoval] =
    useState<EnvironmentPresentation | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers throttled Hub online-machine discovery when opening Machines settings
  useEffect(() => {
    void refreshWebClubComputers();
  }, []);

  const handleAddBackendDialogOpenChange = (open: boolean) => {
    setAddBackendDialogOpen(open);
    if (open) {
      setRouteTarget(null);
    } else {
      setSavedBackendError(null);
    }
  };

  const handleSetSavedBackendEnabled = async (environmentId: EnvironmentId, enabled: boolean) => {
    setSavedBackendError(null);
    const result = await setEnvironmentEnabled({ environmentId, enabled });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
          : enabled
            ? gt("Failed to switch the backend on.")
            : gt("Failed to switch the backend off.");
      setSavedBackendError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: enabled ? gt("Could not switch backend on") : gt("Could not switch backend off"),
          description: message,
        }),
      );
    }
  };

  const removeSavedBackend = async (environment: EnvironmentPresentation) => {
    const environmentId = environment.environmentId;
    setRemovingSavedEnvironmentId(environmentId);
    setSavedBackendError(null);
    const result = await removeEnvironment(environmentId);
    setRemovingSavedEnvironmentId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
          : gt("Failed to remove backend.");
      setSavedBackendError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not remove backend"),
          description: message,
        }),
      );
    }
  };

  const handleRemoveSavedBackend = async (environment: EnvironmentPresentation) => {
    if (environment.relayManaged && hasCloudPublicConfig()) {
      setPendingT3ConnectRemoval(environment);
      return;
    }
    const confirmed = await requestConfirmDialog(
      gt(
        "Remove {environment} from this device?\nThis forgets its pairing, credentials, and cached threads here. Switch it off instead to keep it saved.",
        { environment: environment.label },
      ),
      { variant: "destructive" },
    );
    if (confirmed === true) await removeSavedBackend(environment);
  };

  const canUseRemoteMachine = listedEnvironments.some(
    (environment) => environment.entry.enabled && environment.connection.phase === "connected",
  );
  const machineCount = listedEnvironments.length + (desktopBridge ? 1 : 0);

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...searchableSetting("remote-environments")}
        title={
          machineCount > 0
            ? gt("{count, plural, one {{count} machine} other {{count} machines}}", {
                count: machineCount,
              })
            : gt("Machines")
        }
        headerAction={
          <div className="flex items-center gap-1">
            {savedServerUpdateTargets.length > 1 ? (
              <ServerUpdatesAction targets={savedServerUpdateTargets} variant="ghost-muted" />
            ) : null}
            {desktopBridge && primaryEnvironment && (
              <PairPhoneDialog environmentId={primaryEnvironment.environmentId} />
            )}
            {import.meta.env.VITE_CLUB_HUB_URL && (
              <AddMachineDialog
                open={addBackendDialogOpen && routeTarget === null}
                onOpenChange={handleAddBackendDialogOpenChange}
              />
            )}
            {routeTarget !== null ? (
              <AddEnvironmentDialog
                open={addBackendDialogOpen}
                routeTarget={routeTarget}
                error={savedBackendError}
                savedEnvironments={savedEnvironments}
                onOpenChange={handleAddBackendDialogOpenChange}
                onErrorChange={setSavedBackendError}
              />
            ) : null}
          </div>
        }
      >
        {desktopBridge ? (
          <div>
            <SettingsSearchTarget {...searchableSetting("local-environment")}>
              <LocalMachineRow environment={primaryEnvironment} canDisable={canUseRemoteMachine} />
            </SettingsSearchTarget>
            {primaryEnvironment ? (
              <ClubMachineAgents environmentId={primaryEnvironment.environmentId} />
            ) : null}
          </div>
        ) : primaryEnvironment?.connection.phase === "connected" ? (
          // The browser has no local machine row, but its own server can still run Agents.
          <div className="pt-2">
            <ClubMachineAgents
              environmentId={primaryEnvironment.environmentId}
              machineLabel={primaryEnvironment.label}
            />
          </div>
        ) : null}
        {listedEnvironments.map((environment) => (
          <div key={environment.environmentId}>
            <SavedBackendListRow
              environment={environment}
              removingEnvironmentId={removingSavedEnvironmentId}
              onSetEnabled={handleSetSavedBackendEnabled}
              onRemove={handleRemoveSavedBackend}
              onAddRoute={(target) => {
                setRouteTarget(target);
                setSavedBackendError(null);
                setAddBackendDialogOpen(true);
              }}
            />
            <ClubMachineAgents environmentId={environment.environmentId} />
          </div>
        ))}
        <CloudRemoteEnvironmentRows
          primaryEnvironmentId={primaryEnvironmentId}
          savedEnvironments={savedEnvironments}
        />
      </SettingsSection>
      {hasCloudPublicConfig() ? (
        <RemoveT3ConnectEnvironmentDialog
          environmentLabel={pendingT3ConnectRemoval?.label ?? null}
          environmentId={pendingT3ConnectRemoval?.environmentId ?? null}
          onCancel={() => setPendingT3ConnectRemoval(null)}
          onConfirm={() => {
            if (!pendingT3ConnectRemoval) return;
            setPendingT3ConnectRemoval(null);
            void removeSavedBackend(pendingT3ConnectRemoval);
          }}
        />
      ) : null}
      {peerLinkHosts.map((environment, index) => (
        <LinkedEnvironmentsSettings
          key={environment.environmentId}
          environmentId={environment.environmentId}
          environmentLabel={peerLinkHosts.length > 1 ? environment.label : null}
          isSearchTarget={index === 0}
        />
      ))}
      <LoadBalancingSettings environments={loadBalancingEnvironments} />
      <PullRequestRoutingSettings environments={loadBalancingEnvironments} />
    </SettingsPageContainer>
  );
}
