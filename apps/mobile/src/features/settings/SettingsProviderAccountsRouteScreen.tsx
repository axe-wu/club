import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  isManagedDriverAllowed,
  type ProviderAuthResponse,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { Linking, Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m } from "../../i18n/messages";

import type { MenuAction } from "@react-native-menu/menu";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { ProviderInstanceIcon } from "../../components/ProviderIcon";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ListRow } from "../../components/ui/ListRow";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AddRuntimeModal } from "./AddRuntimeModal";
import { isAcpRegistryAllowedByPolicy, listEnableableBuiltInProviders } from "./provider-discovery";
import {
  acpRegistryManagedAgentIdToUninstall,
  agentsUsingProvider,
  canRemoveProviderInstance,
  isListedProvider,
  planProviderEnabledChange,
  planProviderRemoval,
  providerListRank,
} from "./provider-enabled";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

export function SettingsProviderAccountsRouteScreen({
  route,
}: StaticScreenProps<
  { environmentId: EnvironmentId; instanceId?: ProviderInstanceId } | undefined
>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const permittedEnvironments = useEnvironmentsWithScope(
    availableTargets,
    AuthProvidersManageScope,
  );
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const selectedTargets = route.params
    ? availableTargets.filter((e) => e.environmentId === route.params?.environmentId)
    : availableTargets;
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen
      title={route.params ? (selectedTargets[0]?.label ?? gt("Providers")) : gt("Providers")}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : selectedTargets.length > 1 ? (
          <SettingsSection>
            {selectedTargets.map((environment) => {
              const providers = managedProviders(environment, providersByEnvironment);
              const active = providers.filter((p) => providerListRank(p) === 1).length;
              const attention = providers.filter((p) => providerListRank(p) === 0).length;
              return (
                <ListRow
                  key={environment.environmentId}
                  label={environment.label}
                  leading={
                    <View className="size-9 items-center justify-center rounded-[10px] bg-subtle">
                      <EnvironmentMachineSymbol
                        kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                        size={20}
                        tintColorClassName="accent-icon-muted"
                      />
                    </View>
                  }
                  meta={
                    <View className="flex-row items-center gap-1">
                      <ConnectionStatusDot
                        state={attention ? "connecting" : "connected"}
                        pulse={false}
                        size={6}
                      />
                      <Text textRole="footnote" className="text-foreground-muted">
                        {attention > 0
                          ? gt("{active} active · {attention} need attention", {
                              active,
                              attention,
                            })
                          : gt("{count, plural, one {{count} active} other {{count} active}}", {
                              count: active,
                            })}
                      </Text>
                    </View>
                  }
                  onPress={() =>
                    navigation.dispatch(
                      StackActions.push("SettingsProviderAccounts", {
                        environmentId: environment.environmentId,
                      }),
                    )
                  }
                />
              );
            })}
          </SettingsSection>
        ) : (
          selectedTargets.map((environment) => (
            <SettingsSection
              key={environment.environmentId}
              title={route.params ? undefined : environment.label}
            >
              {!permittedEnvironments.has(environment.environmentId) ? (
                <View className="gap-1 p-4">
                  <Text className="text-base text-foreground">
                    <T>Limited permissions</T>
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt(
                      "This session can view {environment}''s providers but can't change their settings.",
                      { environment: environment.label },
                    )}
                  </Text>
                </View>
              ) : (
                <EnvironmentProviders
                  environment={environment}
                  allProviders={providersByEnvironment.get(environment.environmentId) ?? []}
                  providers={managedProviders(environment, providersByEnvironment).filter(
                    (p) => !route.params?.instanceId || p.instanceId === route.params.instanceId,
                  )}
                  filteredInstanceId={route.params?.instanceId}
                />
              )}
            </SettingsSection>
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentProviders({
  environment,
  allProviders,
  providers,
  filteredInstanceId,
}: {
  readonly environment: SettingsTarget;
  readonly allProviders: ReadonlyArray<ServerProvider>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly filteredInstanceId?: ProviderInstanceId | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
    reportDefect: false,
  });
  const listed = [...providers].sort((a, b) => providerListRank(a) - providerListRank(b));
  const disabled = listed.filter((p) => !p.enabled);
  const canAddMore =
    listEnableableBuiltInProviders(
      allProviders,
      environment.serverConfig.settings,
      environment.serverConfig.managedPolicy,
    ).length > 0 || isAcpRegistryAllowedByPolicy(environment.serverConfig.managedPolicy);

  async function scanRuntimes() {
    if (scanning) return;
    setScanning(true);
    setScanError(null);
    const result = await refreshProviders({
      environmentId: environment.environmentId,
      input: { reloadSecrets: true },
    });
    setScanning(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setScanError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not scan installed runtimes."),
      );
    }
  }

  const renderProvider = (provider: ServerProvider, index: number) =>
    canManageProvider(provider) ? (
      <ProviderAccount
        key={provider.instanceId}
        environment={environment}
        provider={provider}
        divider={index > 0}
      />
    ) : (
      <ProviderStatusRow
        key={provider.instanceId}
        environment={environment}
        provider={provider}
        divider={index > 0}
      />
    );
  const enabled = listed.filter((p) => p.enabled);
  const hasContentAboveActions = enabled.length > 0 || disabled.length > 0 || listed.length === 0;
  return (
    <>
      {enabled.map(renderProvider)}
      {disabled.length > 0 ? (
        <View className={enabled.length > 0 ? "border-t border-border-subtle" : undefined}>
          <SettingsActionRow
            label={gt("Turned off")}
            detail={String(disabled.length)}
            icon={expanded ? "chevron.down" : "chevron.right"}
            onPress={() => setExpanded(!expanded)}
          />
        </View>
      ) : null}
      {expanded ? disabled.map((provider) => renderProvider(provider, 1)) : null}
      {listed.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          <T>
            No runtimes enabled on this machine yet. Scan for installed runtimes or add one below.
          </T>
        </Text>
      ) : null}
      <View className={hasContentAboveActions ? "border-t border-border-subtle" : undefined}>
        <SettingsActionRow
          icon="arrow.clockwise"
          label={gt("Rescan installed runtimes")}
          loading={scanning}
          onPress={() => void scanRuntimes()}
        />
      </View>
      {scanError ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {scanError}
        </Text>
      ) : null}
      {!filteredInstanceId && canAddMore ? (
        <>
          <View className="border-t border-border-subtle">
            <SettingsActionRow
              icon="plus"
              label={gt("Add runtime")}
              onPress={() => setAddModalOpen(true)}
            />
          </View>
          <AddRuntimeModal
            visible={addModalOpen}
            environmentId={environment.environmentId}
            environmentLabel={environment.label}
            providers={allProviders}
            settings={environment.serverConfig.settings}
            managedPolicy={environment.serverConfig.managedPolicy}
            canManageProviders
            showBuiltInTab
            onClose={() => setAddModalOpen(false)}
          />
        </>
      ) : null}
    </>
  );
}

/** Turn a provider on or off on the machine, confirming first when agents depend on it. */
function useProviderEnabledToggle(environment: SettingsTarget, provider: ServerProvider) {
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = resolveProviderInstanceDisplayName(provider);
  const settings = environment.serverConfig.settings;
  async function apply(enabled: boolean) {
    setPending(true);
    setError(null);
    const canWriteSettings = readEnvironmentScope(
      environment.environmentId,
      AuthSettingsWriteScope,
    );
    const { mutation, patch } = planProviderEnabledChange(
      settings,
      provider,
      enabled,
      canWriteSettings,
    );
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch, providerInstanceMutation: mutation },
    });
    setPending(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not update {provider}.", { provider: name }),
      );
    }
  }
  function toggle() {
    if (pending) return;
    if (!provider.enabled) {
      void apply(true);
      return;
    }
    const agents = agentsUsingProvider(settings, provider.instanceId);
    Dialog.alert(
      gt("Turn off {provider}?", { provider: name }),
      agents.length > 0
        ? gt(
            "It turns off on {machine} for every device. These agents can't run until it's back on: {agents}.",
            { machine: environment.label, agents: agents.join(", ") },
          )
        : gt("It turns off on {machine} for every device.", { machine: environment.label }),
      [
        { text: gt("Cancel"), style: "cancel" },
        { text: gt("Turn off"), style: "destructive", onPress: () => void apply(false) },
      ],
    );
  }
  const action: MenuAction = {
    id: "toggleEnabled",
    title: provider.enabled ? gt("Turn off") : gt("Turn on"),
    image: "power",
    attributes: { destructive: provider.enabled, disabled: pending },
  };
  return { action, toggle, pending, error };
}

/** Remove a custom, local, or ACP provider instance after confirming with the user. */
function useProviderRemoval(environment: SettingsTarget, provider: ServerProvider) {
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const uninstallManagedBinary = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    {
      reportFailure: false,
      reportDefect: false,
    },
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = environment.serverConfig.settings;
  const canRemove = canRemoveProviderInstance({
    provider,
    settings,
    managedPolicy: environment.serverConfig.managedPolicy,
  });
  const name = resolveProviderInstanceDisplayName(provider);

  async function applyRemove() {
    setPending(true);
    setError(null);
    const storedInstance = settings.providerInstances[provider.instanceId];
    const canWriteSettings = readEnvironmentScope(
      environment.environmentId,
      AuthSettingsWriteScope,
    );
    const { mutation, patch } = planProviderRemoval(settings, provider, canWriteSettings);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch, providerInstanceMutation: mutation },
    });
    if (result._tag !== "Success") {
      setPending(false);
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (errorDisplayMessage(failure, m) ?? failure.message)
            : gt("Could not remove {provider}.", { provider: name }),
        );
      }
      return;
    }
    const agentId = acpRegistryManagedAgentIdToUninstall(storedInstance);
    if (agentId !== null) {
      await uninstallManagedBinary({
        environmentId: environment.environmentId,
        input: { agentId },
      });
    }
    setPending(false);
  }

  function remove() {
    if (!canRemove || pending) return;
    const agents = agentsUsingProvider(settings, provider.instanceId);
    Dialog.alert(
      gt("Remove {provider}?", { provider: name }),
      agents.length > 0
        ? gt(
            "Its saved settings on {machine} will be removed. These agents will need another runtime: {agents}.",
            { machine: environment.label, agents: agents.join(", ") },
          )
        : gt("Its saved settings on {machine} will be removed.", { machine: environment.label }),
      [
        { text: gt("Cancel"), style: "cancel" },
        { text: gt("Remove"), style: "destructive", onPress: () => void applyRemove() },
      ],
    );
  }

  const action: MenuAction | null = canRemove
    ? {
        id: "removeProvider",
        title: gt("Remove runtime"),
        image: "trash",
        attributes: { destructive: true, disabled: pending },
      }
    : null;

  return { action, remove, pending, error };
}

/** A provider with no in-app sign-in (Claude, CLI-configured ones): status and the on/off switch. */
function ProviderStatusRow({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const toggle = useProviderEnabledToggle(environment, provider);
  const removal = useProviderRemoval(environment, provider);
  const name = resolveProviderInstanceDisplayName(provider);
  const signedIn = provider.auth.status === "authenticated";
  const email = signedIn && provider.enabled ? provider.auth.email?.trim() : undefined;
  const ready =
    provider.enabled && provider.status === "ready" && provider.auth.status !== "unauthenticated";
  const status = !provider.enabled
    ? gt("Turned off")
    : ready
      ? signedIn
        ? gt("Signed in")
        : gt("Available")
      : provider.auth.status === "unauthenticated"
        ? gt("Sign in on this machine")
        : gt("Needs setup on this machine");
  const explain = () =>
    Dialog.alert(
      name,
      provider.message?.trim() ||
        (provider.auth.status === "unauthenticated"
          ? gt("Sign in to {provider} on {machine}, then tap Rescan installed runtimes.", {
              provider: name,
              machine: environment.label,
            })
          : !provider.installed
            ? gt("Install {provider} on {machine}, then tap Rescan installed runtimes.", {
                provider: name,
                machine: environment.label,
              })
            : gt("Check {provider} on {machine}, then tap Rescan installed runtimes.", {
                provider: name,
                machine: environment.label,
              })),
    );
  const actions: MenuAction[] = removal.action ? [toggle.action, removal.action] : [toggle.action];
  const rowError = toggle.error ?? removal.error;
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View className="min-h-16 flex-row items-center gap-3 px-4 py-3">
        <ProviderInstanceIcon
          provider={provider.driver}
          displayName={name}
          iconUrl={provider.iconUrl}
          size={24}
        />
        {provider.enabled && !ready ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${name}, ${status}`}
            onPress={explain}
            className="min-w-0 shrink grow gap-0.5"
          >
            <Text textRole="body" className="text-foreground" numberOfLines={1}>
              {name}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {status}
            </Text>
          </Pressable>
        ) : (
          <ProviderAccountSummary key={email} name={name} status={status} email={email} />
        )}
        {toggle.pending || removal.pending ? (
          <View className="h-11 w-11 items-center justify-center">
            <AppActivityIndicator colorClassName="accent-icon" />
          </View>
        ) : (
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt("{provider} options", { provider: name })}
            title={name}
            actions={actions}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "removeProvider") removal.remove();
              else toggle.toggle();
            }}
          >
            <ControlPill
              icon="ellipsis"
              accessibilityLabel={gt("{provider} options", { provider: name })}
            />
          </Menu>
        )}
      </View>
      {rowError ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {rowError}
        </Text>
      ) : null}
    </View>
  );
}

/** Providers the environment's managed policy allows; the rest cannot run or sign in. */
function managedProviders(
  environment: SettingsTarget,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
) {
  return (providersByEnvironment.get(environment.environmentId) ?? []).filter(
    (provider) =>
      isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver) &&
      isListedProvider(provider, environment.serverConfig.settings.providerInstances),
  );
}

function canManageProvider(provider: ServerProvider) {
  return Boolean(
    provider.setup?.canAuthenticate || (provider.driver === "acpRegistry" && provider.installed),
  );
}

function ProviderAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  const enabledToggle = useProviderEnabledToggle(environment, provider);
  const removal = useProviderRemoval(environment, provider);
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !auth.error &&
    provider.status === "ready" &&
    provider.nativeSessions === undefined &&
    provider.setup?.canAuthenticate !== false &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const disabled = pending || auth.error !== null || isDiscovering;
  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not update provider sign-in."),
      );
    }
    return false;
  }
  function send(response: ProviderAuthResponse) {
    if (!state?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: state.flowId!, interactionId: interaction.id, response },
      }),
    );
  }
  function field(name: string, label: string, secret: boolean) {
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={label}
        secureTextEntry={secret}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }
  const name = resolveProviderInstanceDisplayName(provider);
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const methods = state?.methods ?? [];
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const canSignOut =
    !active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? gt("Turned off")
        : signedIn
          ? provider.status !== "ready" && provider.message
            ? provider.message
            : gt("Signed in")
          : isDiscovering
            ? gt("Discovering sign-in methods…")
            : needsExternalSetup
              ? gt("Needs setup on this machine")
              : !provider.installed
                ? gt("Not installed")
                : usesCredentials
                  ? gt("Connect to load models")
                  : gt("Not signed in");
  // A provider with several sign-in methods picks one from a menu on the same control.
  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const removableMethods = methods.filter((method) => method.canRemove);
  const removeActions: MenuAction[] = removableMethods.length
    ? [
        {
          id: "remove",
          title: gt("Remove incomplete connection"),
          attributes: { disabled: disabled || active || !canRemoveMethod },
          subactions: removableMethods.map((method) => ({
            id: `remove:${method.id}`,
            title: method.name,
            attributes: { destructive: true, disabled: disabled || active || !canRemoveMethod },
          })),
        },
      ]
    : [];
  function startSignIn(methodId?: string) {
    void run(() => start(methodId ? { environmentId, input: { instanceId, methodId } } : target));
  }
  function signOut() {
    Dialog.alert(
      gt("Sign out?"),
      gt(
        "Running threads sharing this sign-in on {environment} will stop. Thread history is kept.",
        { environment: environment.label },
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Sign out"),
          style: "destructive",
          onPress: () => {
            void run(() => logout(target));
          },
        },
      ],
    );
  }
  function onMenuAction(id: string) {
    if (id === "toggleEnabled") enabledToggle.toggle();
    else if (id === "removeProvider") removal.remove();
    else if (id === "signOut") signOut();
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(canSignIn
      ? [
          {
            id: "change",
            title: gt("Change account"),
            image: "person.crop.circle",
            attributes: { disabled: signInDisabled },
            ...(methodActions.length > 1
              ? {
                  subactions: methodActions.map((action) => ({
                    ...action,
                    attributes: { disabled: signInDisabled },
                  })),
                }
              : {}),
          },
        ]
      : []),
    ...(canSignOut
      ? [
          {
            id: "signOut",
            title: gt("Sign out"),
            image: "rectangle.portrait.and.arrow.right",
            attributes: { destructive: true, disabled: disabled || state === null },
          },
        ]
      : []),
    enabledToggle.action,
    ...(removal.action ? [removal.action] : []),
  ];
  const optionsMenu = !active ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt("{provider} account options", { provider: name })}
      title={name}
      actions={accountActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        icon="ellipsis"
        accessibilityLabel={gt("{provider} account options", { provider: name })}
      />
    </Menu>
  ) : null;
  const signInControl =
    canSignIn && !signedIn && methodActions.length > 1 && !signInDisabled ? (
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={gt("Sign in to {provider}", { provider: name })}
        title={gt("Sign in with")}
        actions={[...methodActions, ...removeActions]}
        onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
      >
        <ControlPill
          variant="primary"
          label={gt("Sign in")}
          accessibilityLabel={gt("Sign in to {provider}", { provider: name })}
        />
      </Menu>
    ) : canSignIn && !signedIn ? (
      <ControlPill
        variant="primary"
        label={usesCredentials ? gt("Connect") : gt("Sign in")}
        accessibilityLabel={
          usesCredentials
            ? gt("Connect to {provider}", { provider: name })
            : gt("Sign in to {provider}", { provider: name })
        }
        disabled={signInDisabled}
        onPress={() => startSignIn()}
      />
    ) : null;
  const trailing =
    pending || enabledToggle.pending || removal.pending ? (
      <View className="h-11 w-11 items-center justify-center">
        <AppActivityIndicator colorClassName="accent-icon" />
      </View>
    ) : active && state?.flowId ? (
      <ControlPill
        variant="pill"
        label={gt("Cancel")}
        accessibilityLabel={gt("Cancel {provider} sign-in", { provider: name })}
        disabled={disabled}
        onPress={() => {
          void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
        }}
      />
    ) : (
      <View className="flex-row items-center gap-2">
        {signInControl}
        {optionsMenu}
      </View>
    );
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <View className="min-w-0 grow shrink flex-row items-center gap-3">
          <ProviderInstanceIcon
            provider={provider.driver}
            displayName={name}
            iconUrl={provider.iconUrl}
            size={24}
          />
          <ProviderAccountSummary key={email} name={name} status={status} email={email} />
        </View>
        {trailing}
      </View>
      {interaction?.type === "deviceCode" ||
      interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      showCallback ||
      error ||
      enabledToggle.error ||
      removal.error ||
      auth.error ? (
        <View className="gap-2 px-4 pb-3">
          {interaction?.type === "deviceCode" ? (
            <Text selectable className="text-foreground">
              <T>
                Enter code <Var>{interaction.userCode}</Var> on the sign-in page.
              </T>
            </Text>
          ) : null}
          {interaction?.type === "terminal" ? (
            <>
              <ScrollView className="max-h-64" nestedScrollEnabled>
                <Text selectable className="font-mono text-sm text-foreground">
                  {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
                </Text>
              </ScrollView>
              {field("input", gt("Terminal response"), true)}
              <SettingsActionRow
                icon="arrow.up"
                label={gt("Send response")}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {interaction?.type === "credentials" ? (
            <>
              {interaction.fields.map((entry) => (
                <View key={entry.name}>{field(entry.name, entry.label, entry.secret)}</View>
              ))}
              <SettingsActionRow
                icon="person.crop.circle"
                label={gt("Connect")}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "credentials", values }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {showCallback ? (
            <>
              {field("callback", gt("Final localhost URL"), false)}
              <SettingsActionRow
                icon="arrow.right"
                label={gt("Continue")}
                disabled={disabled || !values.callback?.trim()}
                onPress={() => {
                  if (!state?.flowId) return;
                  void run(() =>
                    complete({
                      environmentId,
                      input: { instanceId, flowId: state.flowId!, callbackUrl: values.callback! },
                    }),
                  ).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {error || auth.error || enabledToggle.error || removal.error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error ?? enabledToggle.error ?? removal.error ?? auth.error}
            </Text>
          ) : null}
        </View>
      ) : null}
      {url ? (
        <SettingsActionRow
          icon="globe"
          label={gt("Open sign-in page")}
          disabled={disabled}
          onPress={() => {
            void (async () => {
              if (
                interaction?.type === "browser" &&
                interaction.requiresConsent &&
                !(await send({ type: "browser", action: "accept" }))
              )
                return;
              await Linking.openURL(url);
            })().catch(() => setError(gt("Could not open the sign-in page.")));
          }}
        />
      ) : null}
    </View>
  );
}

function ProviderAccountSummary({
  name,
  status,
  email,
}: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <>
      <Text textRole="body" className="text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Text accessibilityLiveRegion="polite" textRole="footnote" className="text-foreground-muted">
        {email ? `${status} · ${revealed ? email : "••••••@••••••"}` : status}
      </Text>
    </>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, status].filter(Boolean).join(", ")}
        className="min-w-0 shrink grow gap-0.5"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, status, revealed ? email : null].filter(Boolean).join(", ")}
      accessibilityHint={revealed ? gt("Hides the account email") : gt("Reveals the account email")}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow gap-0.5"
    >
      {content}
    </Pressable>
  );
}
