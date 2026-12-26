import {
  clubHubUrlForEnvironment,
  getActiveClubHubEnvironment,
  getActiveClubHubUrl,
} from "../club/clubHubEnvironment";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps } from "@react-navigation/native";
import {
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { sessionPermissionsUnavailableMessage } from "@t3tools/shared/authScopeOptions";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";
import { Linking, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m } from "../../i18n/messages";

import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { ConnectionEnvironmentRow } from "../connection/ConnectionEnvironmentRow";
import { EnvironmentRoutesSection } from "./EnvironmentRoutesSection";
import { OutdatedServerUpdateSection } from "./OutdatedServerUpdateSection";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  recordClubDesktopLatestVersion,
  useClubDesktopLatestRelease,
} from "../club/clubDesktopUpdates";
import { clubComputerUpgradePromptText, clubNodeModeText } from "../club/clubMachineCardText";
import { isClubMobileApp } from "../club/clubMode";
import {
  resolveClubComputerUpgradeRestart,
  resolveClubNodeMode,
  supportsEnvironmentUpdate,
} from "@t3tools/client-runtime/club-machine-card";
import { canMaintainEnvironment, canUpdateEnvironmentProvider } from "./environment-maintenance";
import { environmentReleaseCheckAtom, releaseCheckValue } from "./environmentUpdateCheck";

export function SettingsEnvironmentDetailRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
}>) {
  return (
    <EnvironmentDetail
      key={route.params.environmentId}
      environmentId={route.params.environmentId}
    />
  );
}

function EnvironmentDetail({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const connections = useRemoteConnections();
  const environment = connections.connectedEnvironments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const session = useAtomValue(environmentSession.sessionStateValueAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const updateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const outdated =
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry
      .serverUpdateRequired === true;
  const updateServer = useAtomCommand(serverEnvironment.updateServer);
  const cancelSelfUpdate = useAtomCommand(serverEnvironment.cancelSelfUpdate);
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const [connectionExpanded, setConnectionExpanded] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [releaseCheck, checkRelease] = useAtom(environmentReleaseCheckAtom(environmentId), {
    mode: "promiseExit",
  });
  const release = releaseCheckValue(releaseCheck);

  const connected = environment?.isEnabled === true && environment.connectionState === "connected";
  const allowed =
    !AsyncResult.isFailure(sessionResult) && canMaintainEnvironment(session, connected);
  const running = updateState.status === "running";
  const providerBusy =
    config?.providers.some(
      (provider) =>
        provider.updateState?.status === "running" || provider.updateState?.status === "queued",
    ) ?? false;
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const busy = !connected || pending !== null || running || providerBusy;
  const disabled = !allowed || busy;
  const version = config?.environment.serverVersion;
  const checkedRelease = release?.fromVersion === version ? release : null;
  const capabilities = config?.environment.capabilities;
  const managedPolicy = config?.managedPolicy;
  const supportUrl = managedPolicy?.supportUrl;
  // The server refuses checks and installs; say so instead of offering them.
  const updatesDenial = managedUpdatesDenial(managedPolicy, messages);

  async function run(label: string, action: () => Promise<void>) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(label);
    setError(null);
    setNotice(null);
    const result = await settlePromise(action);
    pendingRef.current = false;
    setPending(null);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : gt("The action could not be completed. Try again."),
      );
    }
  }

  function requestServerUpdate() {
    const targetVersion = checkedRelease?.targetVersion;
    if (disabled || !targetVersion || !capabilities || !supportsEnvironmentUpdate(capabilities))
      return;
    Dialog.alert(
      environment
        ? gt("Update {environment}?", { environment: environment.environmentLabel })
        : gt("Update environment?"),
      capabilities.serverSelfUpdate === "desktop-managed"
        ? gt(
            "Install {product} {version}. The desktop app will close and relaunch. Running threads may be interrupted.",
            { product: "T3 Code", version: targetVersion },
          )
        : gt(
            "Install {product} {version}. The server will restart and reconnect. Running threads may be interrupted.",
            { product: "T3 Code", version: targetVersion },
          ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Update", { $context: "verb, install an update" }),
          onPress: () =>
            void run("server", async () => {
              if (
                AsyncResult.isFailure(
                  appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
                ) ||
                !canMaintainEnvironment(
                  appAtomRegistry.get(environmentSession.sessionStateValueAtom(environmentId)),
                  connected,
                )
              )
                return;
              const result = await updateServer({
                environmentId,
                input: { targetVersion },
              });
              if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
              setNotice(gt("Updated to {version}.", { version: result.value.targetVersion }));
            }),
        },
      ],
    );
  }

  function requestProviderUpdate(provider: ServerProvider) {
    if (
      busy ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope) ||
      !canUpdateEnvironmentProvider(provider)
    )
      return;
    void run(provider.instanceId, async () => {
      const result = await updateProvider({
        environmentId,
        input: {
          provider: provider.driver,
          instanceId: provider.instanceId,
        },
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
    });
  }

  const club = isClubMobileApp();
  const clubRelease = useClubDesktopLatestRelease(club);
  const clubLatestVersion = !capabilities?.serverSelfUpdate
    ? null
    : checkedRelease
      ? (checkedRelease.targetVersion ?? version ?? null)
      : clubRelease.latestVersion;
  const clubTargetVersion =
    club && version && clubLatestVersion && compareSemverVersions(clubLatestVersion, version) > 0
      ? clubLatestVersion
      : null;

  // Only offer our installer on known Club relay connections. A CLI version alone
  // cannot distinguish a manual t3 installation from a prior Club bootstrap.
  const hub = clubHubUrlForEnvironment(getActiveClubHubEnvironment());
  const canBootstrap =
    club &&
    allowed &&
    !updatesDenial &&
    environment?.isRelayManaged &&
    getActiveClubHubUrl() === hub &&
    capabilities &&
    !capabilities.serverSelfUpdate &&
    !capabilities.clubHeadlessBuild &&
    !capabilities.serverInstallation;

  function requestClubServerUpdate(targetVersion: string) {
    if (disabled || !capabilities || !supportsEnvironmentUpdate(capabilities)) return;
    const supportsIdle = capabilities.serverSelfUpdateIdleRestart === true;
    const prompt = clubComputerUpgradePromptText(
      {
        label: environment?.environmentLabel,
        targetVersion,
        restart: resolveClubComputerUpgradeRestart(capabilities),
      },
      messages,
    );
    Dialog.alert(prompt.title, prompt.message, [
      { text: messages(msg("Cancel")), style: "cancel" },
      {
        text: messages(msg("Upgrade")),
        onPress: () =>
          void run("server", async () => {
            if (
              AsyncResult.isFailure(
                appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
              ) ||
              !canMaintainEnvironment(
                appAtomRegistry.get(environmentSession.sessionStateValueAtom(environmentId)),
                connected,
              )
            )
              return;
            const result = await updateServer({
              environmentId,
              input: {
                targetVersion,
                ...(supportsIdle ? { restartPolicy: "when-idle" as const } : {}),
              },
            });
            if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
            if (result.value.deferred === true) {
              const activeCount = result.value.activeTaskCount ?? 0;
              setNotice(
                activeCount > 0
                  ? gt(
                      "Update to {version} is scheduled. It restarts automatically after {count, plural, one {{count} task finishes} other {{count} tasks finish}}.",
                      { version: result.value.targetVersion, count: activeCount },
                    )
                  : gt("Ready to update to {version}. Restarting and reconnecting automatically…", {
                      version: result.value.targetVersion,
                    }),
              );
            } else {
              setNotice(
                gt("Updated to version {version}.", { version: result.value.targetVersion }),
              );
            }
          }),
      },
    ]);
  }

  function requestCancelWaitingUpdate(requestId?: string) {
    if (!allowed || !connected || pending !== null) return;
    void run("cancel-update", async () => {
      const result = await cancelSelfUpdate({
        environmentId,
        input: requestId ? { requestId } : {},
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
      if (result.value.cancelled) {
        setNotice(gt("The pending restart update was canceled."));
      } else {
        setNotice(result.value.reason ?? gt("There's no update waiting to restart."));
      }
    });
  }

  return (
    <SettingsScreen
      title={environment?.environmentLabel ?? (club ? gt("Machine details") : gt("Environment"))}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <Text className="text-base text-foreground-muted">
            {gt("This environment is no longer saved on this device.")}
          </Text>
        ) : (
          <>
            <SettingsSection title={gt("Connection")}>
              <ConnectionEnvironmentRow
                environment={environment}
                expanded={connectionExpanded}
                onToggle={() => setConnectionExpanded((value) => !value)}
                onReconnect={connections.onReconnectEnvironment}
                onRemove={connections.onRemoveEnvironmentPress}
                onSetEnabled={connections.onSetEnvironmentEnabled}
                onUpdate={connections.onUpdateEnvironment}
              />
            </SettingsSection>
            <EnvironmentRoutesSection environmentId={environmentId} connected={connected} />
            {outdated ? (
              <OutdatedServerUpdateSection
                environmentId={environmentId}
                label={environment.environmentLabel}
              />
            ) : !connected ? (
              <Text className="px-2 text-sm text-foreground-muted">
                {gt("Connect this environment to manage it.")}
              </Text>
            ) : !allowed && !club ? (
              <Text className="px-2 text-sm text-foreground-muted">
                {AsyncResult.isFailure(sessionResult) || session === null || !session.authenticated
                  ? sessionPermissionsUnavailableMessage(
                      {
                        connected,
                        failed: AsyncResult.isFailure(sessionResult),
                        rejected:
                          !AsyncResult.isFailure(sessionResult) && session?.authenticated === false,
                      },
                      messages,
                    )
                  : gt("This connection does not have permission to manage the environment.")}
              </Text>
            ) : null}
            {error ? (
              <Text selectable className="px-2 text-sm text-danger-foreground">
                {error}
              </Text>
            ) : null}
            {notice ? <Text className="px-2 text-sm text-foreground-muted">{notice}</Text> : null}
            {config && !outdated ? (
              <>
                {club ? (
                  <SettingsSection title={gt("Version")}>
                    <View className="gap-1 p-4">
                      <Text className="text-base text-foreground">
                        {gt("Version {version}", {
                          version: capabilities?.clubHeadlessBuild?.slice(0, 12) ?? version,
                        })}
                      </Text>
                      <Text className="text-sm text-foreground-muted">
                        {gt("Run mode: {mode}", {
                          mode: clubNodeModeText(resolveClubNodeMode(capabilities), messages),
                        })}
                      </Text>
                      {managedPolicy ? (
                        <Text className="text-sm text-foreground-muted">
                          {gt("Managing organization: {organization}", {
                            organization: managedPolicy.organization,
                          })}
                        </Text>
                      ) : null}
                      {updatesDenial ? (
                        <Text className="text-sm text-foreground-muted">{updatesDenial}</Text>
                      ) : null}
                      {running ? (
                        <Text
                          className={
                            updateState.stage === "waiting-for-idle"
                              ? "text-sm text-warning-foreground"
                              : "text-sm text-foreground-muted"
                          }
                        >
                          {updateState.stage === "waiting-for-idle"
                            ? (updateState.activeTaskCount ?? 0) > 0
                              ? gt(
                                  "{version} is downloaded. It restarts automatically after {count, plural, one {{count} running task finishes} other {{count} running tasks finish}} (running tasks are not interrupted).",
                                  {
                                    version: updateState.targetVersion,
                                    count: updateState.activeTaskCount ?? 0,
                                  },
                                )
                              : gt("{version} is ready. Restarting and reconnecting shortly…", {
                                  version: updateState.targetVersion,
                                })
                            : updateState.stage === "resuming"
                              ? gt("Restarting and reconnecting…")
                              : updateState.stage === "installing"
                                ? gt("Installing update…")
                                : gt("Downloading and verifying the update in the background…")}
                        </Text>
                      ) : updateState.status === "failed" ? (
                        <Text selectable className="text-sm text-danger-foreground">
                          {updateState.message}
                        </Text>
                      ) : null}
                      {!running && !updatesDenial && capabilities?.serverSelfUpdate ? (
                        <Text className="text-sm text-foreground-muted">
                          {clubTargetVersion
                            ? gt("You can upgrade to version {version}.", {
                                version: clubTargetVersion,
                              })
                            : checkedRelease || clubRelease.latestVersion
                              ? gt("You are up to date.")
                              : (clubRelease.error ??
                                gt("Check whether a new version is available."))}
                        </Text>
                      ) : null}
                      {!running &&
                      clubTargetVersion &&
                      !updatesDenial &&
                      !supportsEnvironmentUpdate(config.environment.capabilities) ? (
                        <Text className="text-sm text-foreground-muted">
                          {gt(
                            "This machine runs as a standalone command-line app and can't update remotely. Upgrade it manually on that machine, then restart.",
                          )}
                        </Text>
                      ) : null}
                    </View>
                    {canBootstrap ? (
                      <SettingsActionRow
                        icon="doc.on.doc"
                        label={gt("Copy automatic update setup command")}
                        onPress={() =>
                          Dialog.alert(
                            gt("Enable automatic updates"),
                            gt(
                              "Only for machines installed with the Club command. Wait for tasks to finish, then run this once as the original user. The service will restart.",
                            ),
                            [
                              { text: gt("Cancel"), style: "cancel" },
                              {
                                text: gt("Copy command"),
                                onPress: () =>
                                  copyTextWithHaptic(
                                    config.environment.platform.os === "windows"
                                      ? `irm '${hub}/api/hub/computers/install.ps1' | iex`
                                      : `curl -fsSL '${hub}/api/hub/computers/install.sh' | sh`,
                                  ),
                              },
                            ],
                          )
                        }
                      />
                    ) : null}
                    {supportUrl ? (
                      <SettingsActionRow
                        icon="questionmark.bubble"
                        label={gt("Get help from {organization}", {
                          organization: managedPolicy.organization,
                        })}
                        onPress={() => void Linking.openURL(supportUrl).catch(() => undefined)}
                      />
                    ) : null}
                    {updateState.status === "running" &&
                    updateState.stage === "waiting-for-idle" ? (
                      <SettingsActionRow
                        icon="xmark.circle.fill"
                        label={gt("Cancel pending restart update")}
                        tone="danger"
                        disabled={!allowed || !connected || pending !== null}
                        loading={pending === "cancel-update"}
                        onPress={() => requestCancelWaitingUpdate(updateState.requestId)}
                      />
                    ) : null}
                    {updatesDenial || running || !capabilities?.serverSelfUpdate ? null : (
                      <SettingsActionRow
                        icon="arrow.clockwise"
                        label={gt("Check for updates")}
                        disabled={disabled || clubRelease.refreshing}
                        loading={pending === "check" || clubRelease.refreshing}
                        onPress={() => {
                          if (disabled || clubRelease.refreshing) return;
                          const fromVersion = config.environment.serverVersion;
                          void run("check", async () => {
                            const exit = await checkRelease({
                              readVersion: async () => fromVersion,
                              clubEnvironment: clubRelease.environment,
                              onLatestVersion: (latest) =>
                                recordClubDesktopLatestVersion(clubRelease.environment, latest),
                            });
                            if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
                          });
                        }}
                      />
                    )}
                    {!running &&
                    clubTargetVersion &&
                    !updatesDenial &&
                    supportsEnvironmentUpdate(config.environment.capabilities) ? (
                      <SettingsActionRow
                        icon="arrow.up.circle"
                        label={
                          updateState.status === "failed"
                            ? gt("Retry upgrade to {version}", { version: clubTargetVersion })
                            : gt("Upgrade to {version}", { version: clubTargetVersion })
                        }
                        disabled={disabled}
                        loading={pending === "server"}
                        onPress={() => requestClubServerUpdate(clubTargetVersion)}
                      />
                    ) : null}
                  </SettingsSection>
                ) : (
                  <SettingsSection title="T3 Code">
                    <View className="gap-1 p-4">
                      <Text className="text-base text-foreground">
                        {gt("Version {version}", { version })}
                      </Text>
                      {managedPolicy ? (
                        <Text className="text-sm text-foreground-muted">
                          {gt("Managed by {organization}", {
                            organization: managedPolicy.organization,
                          })}
                        </Text>
                      ) : null}
                      {updatesDenial ? (
                        <Text className="text-sm text-foreground-muted">{updatesDenial}</Text>
                      ) : null}
                      {running ? (
                        <Text className="text-sm text-foreground-muted">
                          {updateState.stage === "resuming"
                            ? gt("Restarting and reconnecting…")
                            : updateState.stage === "waiting-for-idle"
                              ? gt("Waiting for active tasks before restarting…")
                              : gt("Downloading update…")}
                        </Text>
                      ) : updateState.status === "failed" ? (
                        <Text selectable className="text-sm text-danger-foreground">
                          {updateState.message}
                        </Text>
                      ) : null}
                      {checkedRelease && !updatesDenial ? (
                        <Text className="text-sm text-foreground-muted">
                          {checkedRelease.targetVersion
                            ? gt("Version {version} is available.", {
                                version: checkedRelease.targetVersion,
                              })
                            : gt("You are up to date.")}
                        </Text>
                      ) : null}
                      {checkedRelease?.targetVersion &&
                      !updatesDenial &&
                      !supportsEnvironmentUpdate(config.environment.capabilities) ? (
                        <Text className="text-sm text-foreground-muted">
                          {capabilities?.serverSelfUpdate === "desktop-managed"
                            ? gt("Update the desktop app on this machine.")
                            : gt("Update and restart {product} on this machine.", {
                                product: "T3 Code",
                              })}
                        </Text>
                      ) : null}
                    </View>
                    {supportUrl ? (
                      <SettingsActionRow
                        icon="questionmark.bubble"
                        label={gt("Get help from {organization}", {
                          organization: managedPolicy.organization,
                        })}
                        onPress={() => void Linking.openURL(supportUrl).catch(() => undefined)}
                      />
                    ) : null}
                    {updatesDenial ? null : (
                      <SettingsActionRow
                        icon="arrow.clockwise"
                        label={gt("Check for updates")}
                        disabled={disabled}
                        loading={pending === "check"}
                        onPress={() => {
                          if (disabled) return;
                          const fromVersion = config.environment.serverVersion;
                          void run("check", async () => {
                            const exit = await checkRelease(async () => fromVersion);
                            // `run` owns the error message, so a failed lookup rethrows to it.
                            if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
                          });
                        }}
                      />
                    )}
                    {checkedRelease?.targetVersion &&
                    !updatesDenial &&
                    supportsEnvironmentUpdate(config.environment.capabilities) ? (
                      <SettingsActionRow
                        icon="arrow.up.circle"
                        label={gt("Update to {version}", { version: checkedRelease.targetVersion })}
                        disabled={disabled}
                        loading={pending === "server" || running}
                        onPress={requestServerUpdate}
                      />
                    ) : null}
                  </SettingsSection>
                )}
                <SettingsSection title={gt("Providers")}>
                  <SettingsActionRow
                    icon="arrow.clockwise"
                    label={gt("Refresh providers")}
                    disabled={busy || !canRead}
                    loading={pending === "refresh"}
                    onPress={() => {
                      if (busy || !canRead) return;
                      void run("refresh", async () => {
                        if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
                          return;
                        const result = await refreshProviders({
                          environmentId,
                          input: { reloadSecrets: true },
                        });
                        if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
                        setNotice(gt("Provider status refreshed."));
                      });
                    }}
                  />
                  {config.providers
                    .filter((provider) => provider.enabled)
                    .map((provider) => (
                      <View key={provider.instanceId}>
                        <View className="gap-1 p-4">
                          <View className="flex-row items-center gap-2">
                            <ProviderIcon
                              provider={provider.driver}
                              iconUrl={provider.iconUrl}
                              size={18}
                            />
                            <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground">
                              {provider.displayName ?? provider.driver}
                            </Text>
                          </View>
                          <Text className="text-sm text-foreground-muted">
                            {provider.installed
                              ? (provider.version ??
                                (club ? gt("Installed") : gt("Version unknown")))
                              : gt("Not installed")}
                            {provider.versionAdvisory?.latestVersion
                              ? ` · ${gt("Latest {version}", {
                                  version: provider.versionAdvisory.latestVersion,
                                })}`
                              : ""}
                          </Text>
                          {provider.updateState && provider.updateState.status !== "idle" ? (
                            <Text
                              selectable
                              className={
                                provider.updateState.status === "failed"
                                  ? "text-sm text-danger-foreground"
                                  : "text-sm text-foreground-muted"
                              }
                            >
                              {provider.updateState.message ??
                                {
                                  queued: gt("Update queued"),
                                  running: gt("Update running"),
                                  succeeded: gt("Update succeeded"),
                                  failed: gt("Update failed"),
                                  unchanged: gt("Update unchanged"),
                                }[provider.updateState.status]}
                            </Text>
                          ) : null}
                          {provider.compatibilityAdvisory?.message ? (
                            <Text selectable className="text-sm text-foreground-muted">
                              {provider.compatibilityAdvisory.message}
                            </Text>
                          ) : null}
                          {provider.unavailableReason || provider.message ? (
                            <Text selectable className="text-sm text-foreground-muted">
                              {provider.unavailableReason ?? provider.message}
                            </Text>
                          ) : null}
                          {provider.versionAdvisory?.status === "behind_latest" &&
                          !provider.versionAdvisory.canUpdate ? (
                            <Text className="text-sm text-foreground-muted">
                              {gt("Update this provider on the environment's machine.")}
                            </Text>
                          ) : null}
                        </View>
                        {canUpdateEnvironmentProvider(provider) ? (
                          <SettingsActionRow
                            icon="arrow.up.circle"
                            label={gt("Update {provider}", {
                              provider: provider.displayName ?? provider.driver,
                            })}
                            disabled={busy || !canManageProviders}
                            loading={pending === provider.instanceId}
                            onPress={() => requestProviderUpdate(provider)}
                          />
                        ) : null}
                      </View>
                    ))}
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
