import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ACP_REGISTRY_MAX_AGENTS,
  ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH,
  AuthProvidersManageScope,
  type AcpRegistrySearchAgent,
  type EnvironmentId,
  type ManagedPolicySummary,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubText as Text } from "../club/ClubText";
import { useClubMobilePalette } from "../club/clubTheme";
import { CLUB_FONT_SIZE } from "../club/clubType";
import { m } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { planProviderEnabledChange } from "./provider-enabled";
import {
  ACP_REGISTRY_DRIVER_KIND,
  buildAcpRegistryInstancePlan,
  buildLocalAcpInstancePlan,
  deriveLocalAcpDefaultLabel,
  filterAcpRegistrySearchAgents,
  isAcpRegistryAllowedByPolicy,
  isConfiguredAcpRegistryAgent,
  isLocalAcpAllowedByPolicy,
  listEnableableBuiltInProviders,
  matchLocalAcpPresets,
  parseLocalAcpCommand,
  type LocalAcpPreset,
} from "./provider-discovery";

type AddRuntimeTab = "builtin" | "registry" | "local";

const SEARCH_DEBOUNCE_MS = 300;

export interface AddRuntimeModalProps {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly canManageProviders: boolean;
  /** Onboarding already lists built-in runtimes inline and opens directly on ACP Registry / Local ACP. */
  readonly showBuiltInTab?: boolean;
  readonly onAdded?: (instanceId: ProviderInstanceId) => void;
  readonly onClose: () => void;
}

export function AddRuntimeModal(props: AddRuntimeModalProps) {
  return (
    <Modal visible={props.visible} transparent animationType="slide" onRequestClose={props.onClose}>
      {props.visible ? <AddRuntimeModalSheet {...props} /> : null}
    </Modal>
  );
}

function AddRuntimeModalSheet({
  environmentId,
  environmentLabel,
  providers,
  settings,
  managedPolicy,
  canManageProviders,
  showBuiltInTab = true,
  onAdded,
  onClose,
}: AddRuntimeModalProps) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const mutateProvider = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const prepareAgent = useAtomCommand(serverEnvironment.prepareAcpRegistryAgent, {
    reportFailure: false,
    reportDefect: false,
  });

  const builtInProviders = useMemo(
    () =>
      showBuiltInTab ? listEnableableBuiltInProviders(providers, settings, managedPolicy) : [],
    [showBuiltInTab, providers, settings, managedPolicy],
  );
  const acpRegistryAllowed = isAcpRegistryAllowedByPolicy(managedPolicy);
  const localAcpAllowed = isLocalAcpAllowedByPolicy(managedPolicy);

  const tabs = useMemo<ReadonlyArray<{ readonly id: AddRuntimeTab; readonly label: string }>>(
    () => [
      ...(showBuiltInTab && builtInProviders.length > 0
        ? [
            {
              id: "builtin" as const,
              label: gt("Built-in", { $context: "add runtime tab for built-in runtimes" }),
            },
          ]
        : []),
      ...(acpRegistryAllowed ? [{ id: "registry" as const, label: gt("ACP Registry") }] : []),
      ...(localAcpAllowed ? [{ id: "local" as const, label: gt("Local ACP") }] : []),
    ],
    [showBuiltInTab, builtInProviders.length, acpRegistryAllowed, localAcpAllowed, gt],
  );

  const [selectedTab, setSelectedTab] = useState<AddRuntimeTab | null>(null);
  const activeTab: AddRuntimeTab | null =
    selectedTab !== null && tabs.some((tab) => tab.id === selectedTab)
      ? selectedTab
      : (tabs[0]?.id ?? null);

  const [queryText, setQueryText] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [localCommand, setLocalCommand] = useState("");
  const [localName, setLocalName] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces ACP Registry remote search queries while typing
  useEffect(() => {
    const trimmed = queryText.trim();
    if (trimmed === submittedQuery) return;
    const timer = setTimeout(() => setSubmittedQuery(trimmed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [queryText, submittedQuery]);

  const registrySearch = useEnvironmentQuery(
    activeTab === "registry" && acpRegistryAllowed
      ? serverEnvironment.searchAcpRegistry({
          environmentId,
          input: submittedQuery
            ? { query: submittedQuery }
            : { query: "", limit: ACP_REGISTRY_MAX_AGENTS },
        })
      : null,
  );
  const registryAgents = useMemo(
    () => (registrySearch.data ? filterAcpRegistrySearchAgents(registrySearch.data.agents) : null),
    [registrySearch.data],
  );
  const matchedLocalPresets = useMemo(
    () =>
      registryAgents !== null || registrySearch.error
        ? matchLocalAcpPresets(submittedQuery, registryAgents ?? [], managedPolicy)
        : [],
    [submittedQuery, registryAgents, registrySearch.error, managedPolicy],
  );

  const runMutation = async (key: string, action: () => Promise<ProviderInstanceId | null>) => {
    if (busyRef.current || !canManageProviders) return;
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    busyRef.current = true;
    setBusyKey(key);
    setError(null);
    let addedId: ProviderInstanceId | null = null;
    try {
      addedId = await action();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? (errorDisplayMessage(caught, m) ?? caught.message)
          : gt("Could not add runtime."),
      );
    }
    busyRef.current = false;
    setBusyKey(null);
    if (addedId) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      onAdded?.(addedId);
      onClose();
    }
  };

  const handleEnableBuiltIn = (provider: ServerProvider) => {
    void runMutation(`builtin:${provider.instanceId}`, async () => {
      const { mutation, patch } = planProviderEnabledChange(settings, provider, true);
      const result = await mutateProvider({
        environmentId,
        input: { patch, providerInstanceMutation: mutation },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return null;
        throw squashAtomCommandFailure(result);
      }
      return provider.instanceId;
    });
  };

  const handleAddRegistryAgent = (agent: AcpRegistrySearchAgent) => {
    if (!acpRegistryAllowed) return;
    void runMutation(`registry:${agent.id}`, async () => {
      const prepared = await prepareAgent({
        environmentId,
        input: { agentId: agent.id },
      });
      if (prepared._tag === "Failure") {
        if (isAtomCommandInterrupted(prepared)) return null;
        throw squashAtomCommandFailure(prepared);
      }
      const plan = buildAcpRegistryInstancePlan({
        settings,
        agent,
        prepared: prepared.value,
      });
      const saved = await mutateProvider({
        environmentId,
        input: { patch: {}, providerInstanceMutation: plan.mutation },
      });
      if (saved._tag === "Failure") {
        if (isAtomCommandInterrupted(saved)) return null;
        throw squashAtomCommandFailure(saved);
      }
      return plan.instanceId;
    });
  };

  const handleSelectLocalPreset = (preset: LocalAcpPreset) => {
    if (!localAcpAllowed) return;
    setError(null);
    setLocalCommand(preset.command);
    setLocalName(preset.displayName);
    setSelectedTab("local");
  };

  const handleAddLocalAcp = () => {
    if (!localAcpAllowed) return;
    const parsed = parseLocalAcpCommand(localCommand);
    if (!parsed.ok) {
      setError(
        parsed.reason === "unclosed_quote"
          ? gt("Close the quote in the command before adding.")
          : gt("Enter a command to run, such as hermes acp."),
      );
      return;
    }
    void runMutation("local", async () => {
      const plan = buildLocalAcpInstancePlan({
        settings,
        commandPath: parsed.commandPath,
        commandArgs: parsed.commandArgs,
        displayName: localName,
      });
      const saved = await mutateProvider({
        environmentId,
        input: { patch: {}, providerInstanceMutation: plan.mutation },
      });
      if (saved._tag === "Failure") {
        if (isAtomCommandInterrupted(saved)) return null;
        throw squashAtomCommandFailure(saved);
      }
      return plan.instanceId;
    });
  };

  const localParsedPreview = parseLocalAcpCommand(localCommand);
  const localNamePlaceholder = localParsedPreview.ok
    ? deriveLocalAcpDefaultLabel(localParsedPreview.commandPath)
    : gt("e.g. Hermes Agent");
  const isBusy = busyKey !== null;

  return (
    <KeyboardAvoidingView behavior="padding" style={styles.backdrop}>
      <Pressable style={StyleSheet.absoluteFill} onPress={isBusy ? undefined : onClose} />
      <View
        style={[
          styles.sheet,
          {
            backgroundColor: palette.canvas,
            borderColor: palette.hair,
            paddingBottom: Math.max(insets.bottom, 16),
          },
        ]}
      >
        <View style={[styles.header, { borderBottomColor: palette.hair }]}>
          <View style={styles.headerCopy}>
            <Text style={[styles.title, { color: palette.ink }]}>
              <T>Add runtime</T>
            </Text>
            <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
              {environmentLabel}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Close")}
            disabled={isBusy}
            onPress={onClose}
            style={styles.closeButton}
          >
            <SymbolView name="xmark" size={16} tintColor={palette.muted} />
          </Pressable>
        </View>

        {tabs.length > 1 ? (
          <View style={[styles.tabRow, { borderBottomColor: palette.hair }]}>
            {tabs.map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  disabled={isBusy}
                  onPress={() => {
                    setError(null);
                    setSelectedTab(tab.id);
                  }}
                  style={[
                    styles.tabButton,
                    {
                      backgroundColor: selected ? palette.ink : palette.surface,
                      borderColor: selected ? palette.ink : palette.hair,
                    },
                  ]}
                >
                  <Text
                    style={[styles.tabLabel, { color: selected ? palette.canvas : palette.ink }]}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {error ? (
          <View style={[styles.errorBanner, { borderColor: palette.statusFailed }]}>
            <Text
              accessibilityRole="alert"
              style={[styles.errorText, { color: palette.statusFailed }]}
            >
              {error}
            </Text>
          </View>
        ) : null}

        {!canManageProviders ? (
          <View style={styles.stateBox}>
            <Text style={[styles.stateText, { color: palette.muted }]}>
              <T>This session can view runtimes but can't add or enable them.</T>
            </Text>
          </View>
        ) : activeTab === null ? (
          <View style={styles.stateBox}>
            <Text style={[styles.stateText, { color: palette.muted }]}>
              <T>No additional runtimes are allowed on this machine.</T>
            </Text>
          </View>
        ) : activeTab === "builtin" ? (
          <ScrollView
            style={styles.list}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
          >
            {builtInProviders.map((provider) => {
              const name = resolveProviderInstanceDisplayName(provider);
              const enabling = busyKey === `builtin:${provider.instanceId}`;
              return (
                <Pressable
                  key={provider.instanceId}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => handleEnableBuiltIn(provider)}
                  style={({ pressed }) => [
                    styles.itemCard,
                    {
                      backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                      borderColor: palette.hair,
                    },
                  ]}
                >
                  <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />
                  <View style={styles.itemCopy}>
                    <Text numberOfLines={1} style={[styles.itemTitle, { color: palette.ink }]}>
                      {name}
                    </Text>
                    <Text numberOfLines={1} style={[styles.itemSub, { color: palette.muted }]}>
                      {provider.installed
                        ? gt("Installed on {machine}", { machine: environmentLabel })
                        : gt("Enable to configure")}
                    </Text>
                  </View>
                  {enabling ? (
                    <ActivityIndicator size="small" color={palette.ink} />
                  ) : (
                    <Text style={[styles.actionPillText, { color: palette.statusRunning }]}>
                      <T>Enable</T>
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </ScrollView>
        ) : activeTab === "registry" ? (
          <View style={styles.tabBody}>
            <View style={styles.searchBar}>
              <View
                style={[
                  styles.searchInputWrap,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                <SymbolView name="magnifyingglass" size={15} tintColor={palette.muted} />
                <TextInput
                  accessibilityLabel={gt("Search ACP Registry")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!isBusy}
                  maxLength={ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH}
                  placeholder={gt("Search ACP Registry (e.g. Hermes, Goose…)")}
                  placeholderTextColor={palette.muted}
                  returnKeyType="search"
                  value={queryText}
                  onChangeText={(value) => {
                    setError(null);
                    setQueryText(value.slice(0, ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH));
                  }}
                  onSubmitEditing={() => {
                    const trimmed = queryText.trim();
                    setSubmittedQuery(trimmed);
                    if (trimmed === submittedQuery) registrySearch.refresh();
                  }}
                  style={[styles.searchInput, { color: palette.ink }]}
                />
                {queryText.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Clear search")}
                    disabled={isBusy}
                    onPress={() => {
                      setQueryText("");
                      setSubmittedQuery("");
                    }}
                  >
                    <SymbolView name="xmark.circle.fill" size={15} tintColor={palette.muted} />
                  </Pressable>
                ) : null}
              </View>
            </View>

            <ScrollView
              style={styles.list}
              contentContainerStyle={styles.listContent}
              keyboardShouldPersistTaps="handled"
            >
              {matchedLocalPresets.map((preset) => (
                <Pressable
                  key={`local-preset:${preset.id}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => handleSelectLocalPreset(preset)}
                  style={({ pressed }) => [
                    styles.itemCard,
                    {
                      backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                      borderColor: palette.hair,
                    },
                  ]}
                >
                  <ProviderIcon provider={ACP_REGISTRY_DRIVER_KIND} size={22} />
                  <View style={styles.itemCopy}>
                    <Text numberOfLines={1} style={[styles.itemTitle, { color: palette.ink }]}>
                      {gt("Add {name} via Local ACP", { name: preset.displayName })}
                    </Text>
                    <Text numberOfLines={1} style={[styles.itemSub, { color: palette.muted }]}>
                      {preset.command}
                    </Text>
                  </View>
                  <SymbolView name="chevron.right" size={14} tintColor={palette.muted} />
                </Pressable>
              ))}
              {registrySearch.isPending && registryAgents === null ? (
                <View style={styles.stateBox}>
                  <ActivityIndicator color={palette.muted} />
                  <Text style={[styles.stateText, { color: palette.muted }]}>
                    <T>Searching ACP Registry…</T>
                  </Text>
                </View>
              ) : registrySearch.error ? (
                <View style={styles.stateBox}>
                  <Text style={[styles.stateText, { color: palette.statusFailed }]}>
                    {registrySearch.error}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => registrySearch.refresh()}
                    style={[styles.retryButton, { borderColor: palette.hair }]}
                  >
                    <Text style={[styles.retryLabel, { color: palette.ink }]}>
                      <T>Retry</T>
                    </Text>
                  </Pressable>
                </View>
              ) : registryAgents &&
                registryAgents.length === 0 &&
                matchedLocalPresets.length === 0 ? (
                <View style={styles.stateBox}>
                  <Text style={[styles.stateText, { color: palette.muted }]}>
                    <T>No compatible ACP agents found. Try a broader search or use Local ACP.</T>
                  </Text>
                </View>
              ) : (
                registryAgents?.map((agent) => {
                  const alreadyAdded = isConfiguredAcpRegistryAgent(
                    settings.providerInstances,
                    agent.id,
                  );
                  const preparing = busyKey === `registry:${agent.id}`;
                  return (
                    <View
                      key={agent.id}
                      style={[
                        styles.itemCard,
                        { backgroundColor: palette.surface, borderColor: palette.hair },
                      ]}
                    >
                      <ProviderIcon
                        provider={ACP_REGISTRY_DRIVER_KIND}
                        iconUrl={agent.icon}
                        size={22}
                      />
                      <View style={styles.itemCopy}>
                        <Text numberOfLines={1} style={[styles.itemTitle, { color: palette.ink }]}>
                          {agent.name}
                        </Text>
                        {agent.description ? (
                          <Text
                            numberOfLines={2}
                            style={[styles.itemSub, { color: palette.muted }]}
                          >
                            {agent.description}
                          </Text>
                        ) : null}
                      </View>
                      <Pressable
                        accessibilityRole="button"
                        disabled={isBusy || alreadyAdded}
                        onPress={() => handleAddRegistryAgent(agent)}
                        style={[
                          styles.addPill,
                          {
                            backgroundColor: alreadyAdded ? palette.surfaceRaised : palette.ink,
                            opacity: isBusy && !preparing ? 0.5 : 1,
                          },
                        ]}
                      >
                        {preparing ? (
                          <ActivityIndicator size="small" color={palette.canvas} />
                        ) : (
                          <Text
                            style={[
                              styles.addPillLabel,
                              { color: alreadyAdded ? palette.muted : palette.canvas },
                            ]}
                          >
                            {alreadyAdded ? gt("Added") : gt("Add")}
                          </Text>
                        )}
                      </Pressable>
                    </View>
                  );
                })
              )}
            </ScrollView>
          </View>
        ) : (
          <ScrollView
            style={styles.list}
            contentContainerStyle={styles.formContent}
            keyboardShouldPersistTaps="handled"
          >
            <Text style={[styles.formHint, { color: palette.muted }]}>
              {gt("Run an installed ACP command on {machine}, for example hermes acp.", {
                machine: environmentLabel,
              })}
            </Text>
            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.ink }]}>
                <T>Command</T>
              </Text>
              <TextInput
                accessibilityLabel={gt("Local ACP command")}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!isBusy}
                placeholder={gt("e.g. hermes acp")}
                placeholderTextColor={palette.muted}
                returnKeyType="next"
                value={localCommand}
                onChangeText={(value) => {
                  setError(null);
                  setLocalCommand(value);
                }}
                style={[
                  styles.textInput,
                  {
                    color: palette.ink,
                    backgroundColor: palette.surface,
                    borderColor: palette.hair,
                  },
                ]}
              />
            </View>
            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.ink }]}>
                <T>Display name (optional)</T>
              </Text>
              <TextInput
                accessibilityLabel={gt("Runtime display name")}
                autoCorrect={false}
                editable={!isBusy}
                placeholder={localNamePlaceholder}
                placeholderTextColor={palette.muted}
                returnKeyType="done"
                value={localName}
                onChangeText={(value) => {
                  setError(null);
                  setLocalName(value);
                }}
                onSubmitEditing={handleAddLocalAcp}
                style={[
                  styles.textInput,
                  {
                    color: palette.ink,
                    backgroundColor: palette.surface,
                    borderColor: palette.hair,
                  },
                ]}
              />
            </View>
            <Pressable
              accessibilityRole="button"
              disabled={isBusy || !localCommand.trim()}
              onPress={handleAddLocalAcp}
              style={[
                styles.primaryButton,
                {
                  backgroundColor: localCommand.trim() ? palette.ink : palette.surfaceRaised,
                },
              ]}
            >
              {busyKey === "local" ? (
                <ActivityIndicator size="small" color={palette.canvas} />
              ) : (
                <Text
                  style={[
                    styles.primaryLabel,
                    { color: localCommand.trim() ? palette.canvas : palette.muted },
                  ]}
                >
                  <T>Add local ACP runtime</T>
                </Text>
              )}
            </Pressable>
          </ScrollView>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.34)",
    justifyContent: "flex-end",
  },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    maxHeight: "86%",
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    fontSize: CLUB_FONT_SIZE.body,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: CLUB_FONT_SIZE.caption,
  },
  closeButton: {
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  tabRow: {
    flexDirection: "row",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tabButton: {
    flex: 1,
    minHeight: 36,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  tabLabel: {
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "600",
  },
  tabBody: {
    flexShrink: 1,
  },
  searchBar: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 4,
  },
  searchInputWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 42,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    flex: 1,
    fontSize: CLUB_FONT_SIZE.body,
    paddingVertical: 8,
  },
  errorBanner: {
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  errorText: {
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 18,
  },
  list: {
    maxHeight: 420,
  },
  listContent: {
    padding: 16,
    gap: 10,
  },
  formContent: {
    padding: 16,
    gap: 14,
  },
  formHint: {
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 19,
  },
  fieldGroup: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: CLUB_FONT_SIZE.label,
    fontWeight: "600",
  },
  textInput: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: CLUB_FONT_SIZE.body,
  },
  itemCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  itemCopy: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  itemTitle: {
    fontSize: CLUB_FONT_SIZE.body,
    fontWeight: "600",
  },
  itemSub: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 17,
  },
  actionPillText: {
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "600",
  },
  addPill: {
    minHeight: 32,
    minWidth: 64,
    paddingHorizontal: 12,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  addPillLabel: {
    fontSize: CLUB_FONT_SIZE.caption,
    fontWeight: "600",
  },
  stateBox: {
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    paddingVertical: 28,
    paddingHorizontal: 16,
  },
  stateText: {
    fontSize: CLUB_FONT_SIZE.footnote,
    textAlign: "center",
    lineHeight: 19,
  },
  retryButton: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  retryLabel: {
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "600",
  },
  primaryButton: {
    minHeight: 44,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
  },
  primaryLabel: {
    fontSize: CLUB_FONT_SIZE.body,
    fontWeight: "600",
  },
});
