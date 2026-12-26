import {
  classifyClubEnvironmentUpdate,
  resolveClubEnvironmentUpdateNotice,
  resolveClubMachineAction,
  resolveClubMachineStatus,
} from "@t3tools/client-runtime/club-machine-card";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import { SessionPermissions } from "./SessionPermissions";
import {
  ChevronsLeftRightEllipsisIcon,
  EllipsisIcon,
  PowerIcon,
  RouteIcon,
  ShieldIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import {
  hasSavedBearerRoute,
  connectionErrorText,
  connectionStatusText,
  environmentMcpUrl,
} from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { msg, T, useGT, useMessages } from "gt-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { EnvironmentIconMenu } from "./EnvironmentIconPicker";
import { EnvironmentRoutesList } from "./EnvironmentRoutesList";
import {
  ConnectionDiagnosisPanel,
  ConnectionDiagnosisSummary,
  useConnectionDiagnosis,
} from "./ConnectionDiagnosisDetails";
import { usePreparedConnection } from "~/state/session";
import { EnvironmentRow, environmentTransportLabel } from "./EnvironmentRow";
import {
  clubEnvironmentUpdateNoticeText,
  clubMachineActionLabel,
  clubMachineStatusText,
} from "@t3tools/client-runtime/club-machine-card";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { environmentCatalog } from "~/connection/catalog";
import { environmentSession } from "~/state/session";
import { type EnvironmentPresentation, useRelayEnvironmentDiscovery } from "~/state/environments";
import { APP_VERSION } from "~/branding";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "~/state/server";
import {
  canUpdateServer,
  OutdatedServerUpdateAction,
  ServerUpdateAction,
} from "../ServerUpdateAction";
import { CLUB_MACHINE_DOT_CLASS, ConnectionStatusDot } from "../ConnectionStatusDot";
import { Spinner } from "../ui/spinner";
import { CloudEnvironmentConnectRows } from "../cloud/CloudEnvironmentConnectList";

type SavedBackendListRowProps = {
  environment: EnvironmentPresentation;
  removingEnvironmentId: EnvironmentId | null;
  onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  onRemove: (environment: EnvironmentPresentation) => void;
  onAddRoute: (environment: EnvironmentPresentation) => void;
};

export function SavedBackendListRow({
  environment,
  removingEnvironmentId,
  onSetEnabled,
  onRemove,
  onAddRoute,
}: SavedBackendListRowProps) {
  const messages = useMessages();
  const gt = useGT();
  const [routesOpen, setRoutesOpen] = useState(false);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [diagnosisOpen, setDiagnosisOpen] = useState(false);
  const environmentId = environment.environmentId;
  const { connection } = environment;
  const unsupported = connection.phase === "unsupported";
  const blocked = unsupported && !hasSavedBearerRoute(environment.entry);
  const enabled = environment.entry.enabled && !unsupported;
  const isConnected = connection.phase === "connected";
  const isRemoving = removingEnvironmentId === environmentId;
  const errorTraceId = connection.traceId;
  const { copyToClipboard: copyTraceIdToClipboard } = useCopyToClipboard<{ traceId: string }>({
    target: {
      target: "trace ID",
      unavailableMessage: msg("Clipboard API is unavailable while copying trace ID."),
      failureMessage: msg("Failed to copy trace ID to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not copy trace ID"),
          description: error.message,
        }),
      );
    },
  });
  const copyTraceId = (traceId: string) => {
    copyTraceIdToClipboard(traceId, { traceId });
  };
  const { copyToClipboard: copyMcpUrl } = useCopyToClipboard<{ url: string }>({
    target: {
      target: "MCP URL",
      unavailableMessage: msg("Clipboard API is unavailable while copying MCP URL."),
      failureMessage: msg("Failed to copy MCP URL to the clipboard."),
    },
    onCopy: ({ url }) => {
      toastManager.add({
        type: "success",
        title: gt("MCP URL copied"),
        description: gt("Add it to an agent, e.g. claude mcp add --transport http t3 {url}", {
          url,
        }),
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not copy MCP URL"),
          description: error.message,
        }),
      );
    },
  });
  const versionMismatch = resolveServerConfigVersionMismatch(environment.serverConfig, messages);
  const serverUpdateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const canMaintain = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    canUpdateServer,
  );
  const resumingServerUpdate =
    serverUpdateState.status === "running" && serverUpdateState.stage === "resuming";
  const serverVersion = environment.serverConfig?.environment.serverVersion ?? null;
  const capabilities = environment.serverConfig?.environment.capabilities;
  // Discovery empties its map on every refresh, so hold the last descriptor
  // seen or the glyph would blink back to the generic one each time.
  const relayDiscovery = useRelayEnvironmentDiscovery();
  const discoveredDescriptor = Option.getOrNull(
    relayDiscovery.environments.get(environmentId)?.status ?? Option.none(),
  )?.descriptor;
  const [lastDescriptor, setLastDescriptor] = useState(discoveredDescriptor);
  if (discoveredDescriptor !== undefined && discoveredDescriptor !== lastDescriptor) {
    setLastDescriptor(discoveredDescriptor);
  }
  const discoveredRelayHttpBaseUrl =
    relayDiscovery.environments.get(environmentId)?.environment.endpoint.httpBaseUrl;
  const [lastRelayHttpBaseUrl, setLastRelayHttpBaseUrl] = useState(discoveredRelayHttpBaseUrl);
  if (
    discoveredRelayHttpBaseUrl !== undefined &&
    discoveredRelayHttpBaseUrl !== lastRelayHttpBaseUrl
  ) {
    setLastRelayHttpBaseUrl(discoveredRelayHttpBaseUrl);
  }
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const { diagnosis: currentDiagnosis, state: connectionState } =
    useConnectionDiagnosis(environment);
  const diagnosis = resumingServerUpdate ? null : currentDiagnosis;
  const prepared = usePreparedConnection(environmentId);
  const connectedTarget = isConnected && prepared._tag === "Some" ? prepared.value.target : null;
  const mcpUrl = environmentMcpUrl({
    entry: environment.entry,
    relayHttpBaseUrl: discoveredRelayHttpBaseUrl ?? lastRelayHttpBaseUrl,
    connectedTarget,
  });
  const machineKind = resolveEnvironmentMachineKind(
    environment.serverConfig ??
      (lastDescriptor === undefined ? null : { environment: lastDescriptor }),
  );

  const update = classifyClubEnvironmentUpdate({
    connected: enabled && isConnected,
    incompatible: unsupported && environment.entry.serverUpdateRequired === true,
    serverVersion,
    latestVersion: versionMismatch?.clientVersion ?? serverVersion,
    capabilities,
    updateState: serverUpdateState,
    updatesDenial: managedUpdatesDenial(environment.serverConfig?.managedPolicy, messages),
  });
  const status = resolveClubMachineStatus({
    enabled: environment.entry.enabled,
    phase: connection.phase,
    awaitingApproval: connection.phase === "reconnecting" && connection.awaitingApproval,
    restarting: resumingServerUpdate,
  });
  const action = resolveClubMachineAction({
    enabled: environment.entry.enabled,
    phase: connection.phase,
    update,
    canMaintain,
    updateFailed: serverUpdateState.status === "failed",
  });
  const updateTarget = {
    environmentId,
    serverLabel: gt("{label} server", {
      label: environment.label,
      $context: "names a T3 server inside sentences such as {serverLabel} updated",
    }),
    selfUpdate: resolveServerSelfUpdateCapability(environment.serverConfig),
    installation: capabilities?.serverInstallation,
    desktopAppUpdate: supportsDesktopAppUpdate(environment.serverConfig),
  };
  const failureText =
    serverUpdateState.status === "failed"
      ? serverUpdateFailureText(serverUpdateState, messages)
      : null;
  const updateNotice = resolveClubEnvironmentUpdateNotice(update);
  const updateText = updateNotice ? clubEnvironmentUpdateNoticeText(updateNotice, messages) : null;
  const statusTooltip = [
    environmentTransportLabel(environment, connectedTarget, messages),
    unsupported
      ? (connectionErrorText(connection, messages) ?? connectionStatusText(connection, messages))
      : enabled
        ? connectionStatusText(connection, messages)
        : null,
  ]
    .filter((value): value is string => value !== null)
    .join("\n");

  return (
    <EnvironmentRow
      kind={machineKind}
      label={environment.label}
      dimmed={!enabled}
      subtitle={
        <span className="flex min-w-0 items-center gap-1.5">
          <ConnectionStatusDot dotClassName={CLUB_MACHINE_DOT_CLASS[status.dot]} />
          <Tooltip>
            {/* The status can change while the tooltip is open, and base-ui only
                re-measures the popup when the trigger's payload changes. */}
            <TooltipTrigger payload={statusTooltip} render={<span className="min-w-0 truncate" />}>
              {[
                clubMachineStatusText(status.kind, messages),
                capabilities?.clubHeadlessBuild?.slice(0, 12) ??
                  (update.currentVersion ? `v${update.currentVersion}` : null),
              ]
                .filter(Boolean)
                .join(" · ")}
            </TooltipTrigger>
            <TooltipPopup side="top" className="whitespace-pre-wrap">
              {statusTooltip}
            </TooltipPopup>
          </Tooltip>
        </span>
      }
      below={
        failureText ? (
          <p className="truncate text-xs text-destructive" role="alert">
            {failureText}
          </p>
        ) : diagnosis ? (
          <ConnectionDiagnosisSummary
            diagnosis={diagnosis}
            retryAt={connectionState.phase === "backoff" ? connectionState.retryAt : null}
            attempt={connectionState.attempt}
            expanded={diagnosisOpen}
            onToggle={() => setDiagnosisOpen((open) => !open)}
          />
        ) : updateText ? (
          <p
            className={cn(
              "truncate text-xs",
              update.kind === "incompatible"
                ? "text-destructive"
                : update.kind === "upgradable" || update.kind === "waiting-for-idle"
                  ? "text-warning"
                  : "text-muted-foreground",
            )}
          >
            {updateText}
          </p>
        ) : null
      }
      detail={
        <>
          {diagnosis && diagnosisOpen ? (
            <ConnectionDiagnosisPanel
              hostLabel={environment.label}
              diagnosis={diagnosis}
              onRetry={() => void retryNow(environmentId)}
            />
          ) : null}
          {routesOpen && (
            <EnvironmentRoutesList
              environment={environment}
              onAddRoute={
                window.desktopBridge ||
                (!environment.relayManaged && relayDiscovery.environments.has(environmentId))
                  ? () => onAddRoute(environment)
                  : undefined
              }
            />
          )}
          {permissionsOpen && (
            <div id={`remote-permissions-${environmentId}`} className="mt-2">
              <SessionPermissions
                environmentId={environmentId}
                connected={isConnected}
                routeContext
              />
            </div>
          )}
        </>
      }
    >
      {action?.kind === "progress" ? (
        <Button size="xs" variant="outline" disabled>
          <Spinner size="sm" />
          {clubMachineActionLabel(action, messages)}
        </Button>
      ) : action?.kind === "upgrade-outdated" ? (
        <OutdatedServerUpdateAction
          environmentId={environmentId}
          serverLabel={updateTarget.serverLabel}
          fromVersion={lastDescriptor?.serverVersion}
          targetVersion={APP_VERSION}
          label={clubMachineActionLabel(action, messages)}
          variant="default"
        />
      ) : action?.kind === "upgrade" ? (
        <ServerUpdateAction
          {...updateTarget}
          targetVersion={action.targetVersion}
          label={clubMachineActionLabel(action, messages)}
          variant="default"
        />
      ) : action?.kind === "enable" ? (
        <Button
          size="xs"
          variant="outline"
          disabled={isRemoving || blocked}
          onClick={() => onSetEnabled(environmentId, true)}
        >
          {clubMachineActionLabel(action, messages)}
        </Button>
      ) : action?.kind === "reconnect" ? (
        <Button size="xs" variant="outline" onClick={() => void retryNow(environmentId)}>
          {clubMachineActionLabel(action, messages)}
        </Button>
      ) : update.kind === "manual-update" &&
        update.targetVersion &&
        updateTarget.selfUpdate === null ? (
        <ServerUpdateAction {...updateTarget} targetVersion={update.targetVersion} />
      ) : null}
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              disabled={isRemoving}
              aria-label={gt("More actions for {label}", { label: environment.label })}
            />
          }
        >
          <EllipsisIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
          <EnvironmentIconMenu
            environmentId={environmentId}
            serverConfig={environment.serverConfig}
          />
          <MenuItem onClick={() => setRoutesOpen((open) => !open)}>
            <RouteIcon />
            {routesOpen ? gt("Hide routes") : gt("Routes")}
          </MenuItem>
          <MenuItem onClick={() => setPermissionsOpen((open) => !open)}>
            <ShieldIcon />
            <T>Permissions</T>
          </MenuItem>
          {mcpUrl ? (
            <MenuItem onClick={() => copyMcpUrl(mcpUrl, { url: mcpUrl })}>
              <T>Copy MCP URL</T>
            </MenuItem>
          ) : null}
          {errorTraceId ? (
            <MenuItem onClick={() => copyTraceId(errorTraceId)}>
              <T>Copy trace ID</T>
            </MenuItem>
          ) : null}
          <MenuSeparator />
          {enabled ? (
            <MenuItem onClick={() => onSetEnabled(environmentId, false)}>
              <PowerIcon />
              {gt("Disable")}
            </MenuItem>
          ) : null}
          <MenuItem variant="destructive" onClick={() => onRemove(environment)}>
            {isRemoving ? gt("Removing…") : gt("Remove from this device…")}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </EnvironmentRow>
  );
}

function EmptyRemoteEnvironments() {
  const gt = useGT();
  // The local machine row already fills the list on desktop.
  if (window.desktopBridge) return null;

  return (
    <Empty className="min-h-52">
      <EmptyMedia variant="icon">
        <ChevronsLeftRightEllipsisIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>No saved machines</T>
        </EmptyTitle>
        <EmptyDescription>
          {gt("Open Club on your desktop and sign in with the same account.")}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

export function CloudRemoteEnvironmentRows({
  primaryEnvironmentId,
  savedEnvironments,
}: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
}) {
  return hasCloudPublicConfig() ? (
    <CloudEnvironmentConnectRows
      primaryEnvironmentId={primaryEnvironmentId}
      savedEnvironments={savedEnvironments}
      empty={<EmptyRemoteEnvironments />}
    />
  ) : savedEnvironments.length === 0 ? (
    <EmptyRemoteEnvironments />
  ) : null;
}
