import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildProjectCreateCommand,
  findExistingAddProject,
  resolveAddProjectPath,
} from "@t3tools/client-runtime/operations/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { MiddleTruncateText } from "../../components/ui/MiddleTruncateText";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ClubAgent,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubText as Text, ClubTextInput as TextInput } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { buildModelOptions } from "../../lib/modelOptions";
import { uuidv4 } from "../../lib/uuid";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { steadyNavigationThreadShellsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { waitForThreadShell } from "../threads/threadForkNavigation";
import { useSoftKeyboardShowing } from "../keyboard/useSoftKeyboardShowing";

import { ClubAvatar } from "./ClubAvatarView";
import {
  CLUB_AGENT_NO_PROJECT_DESCRIPTION_MESSAGE,
  CLUB_AGENT_NO_PROJECT_MESSAGE,
  CLUB_AGENT_NO_PROJECT_VALUE,
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
} from "./clubAgentWorkspace";
import { ClubProjectDirectoryModal, rankClubProjectDirectories } from "./ClubProjectDirectoryModal";
import { useClubMobilePalette } from "./clubTheme";
import { AddRuntimeModal } from "../settings/AddRuntimeModal";
import {
  isAcpRegistryAllowedByPolicy,
  isProviderExplicitlyDisabled,
  partitionOnboardingRuntimes,
} from "../settings/provider-discovery";
import { planProviderEnabledChange } from "../settings/provider-enabled";

const SETUP_STEPS = ["runtime", "workspace", "name", "duty"] as const;

const DUTY_PRESETS = [
  {
    id: "research",
    label: msg("Research"),
    displayDescription: msg(
      "Help me find information, verifying original sources and publication dates first; separate facts from speculation, and give a brief conclusion with traceable sources.",
    ),
    description:
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Saved as the Agent's role text that the model reads; displayDescription is what users see.
      "帮我查找资料，优先核实原始来源和发布时间；区分事实与推测，给出简短结论和可追溯的出处。",
  },
  {
    id: "code",
    label: msg("Write code"),
    displayDescription: msg(
      "Help me understand the requirements and existing code, find the root cause first, then implement a simple, working solution; run the relevant checks and explain the changes and risks.",
    ),
    description:
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Saved as the Agent's role text that the model reads; displayDescription is what users see.
      "帮我理解需求和现有代码，先找问题根因，再实现简洁可用的方案；完成相关验证，说明改动和风险。",
  },
  {
    id: "analysis",
    label: msg("Analyze"),
    displayDescription: msg(
      "Help me break down the problem and check the key data and assumptions; state the conclusion first, then explain the reasoning, trade-offs and uncertainties.",
    ),
    description:
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Saved as the Agent's role text that the model reads; displayDescription is what users see.
      "帮我拆解问题，核对关键数据和假设；先说清结论，再说明依据、取舍和不确定之处。",
  },
  {
    id: "ideas",
    label: msg("Talk through ideas"),
    displayDescription: msg(
      "Discuss ideas with me, first understanding the problem I want to solve; answer naturally and concisely, and ask one key follow-up question when needed.",
    ),
    description:
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Saved as the Agent's role text that the model reads; displayDescription is what users see.
      "陪我讨论想法，先理解我想解决的问题；回答自然简洁，需要时提出一个关键追问。",
  },
] as const;

interface ConfirmedAnswer {
  readonly step: (typeof SETUP_STEPS)[number];
  readonly header: string;
  readonly question: string;
  readonly value: string;
}

function describeRuntime(
  provider: ServerProvider,
  explicitlyDisabled: boolean,
  hasModel: boolean,
  resolve: MessageResolver,
): string {
  if (explicitlyDisabled || !provider.enabled) return resolve(msg("Disabled"));
  if (!provider.installed) return resolve(msg("Install it on the Agent's machine"));
  if (provider.auth.status === "unauthenticated") return resolve(msg("Sign-in required"));
  if (provider.status === "error" || provider.availability === "unavailable") {
    return resolve(msg("Temporarily unavailable"));
  }
  if (provider.driver === "antigravity" && provider.auth.status === "unknown" && !hasModel) {
    return resolve(msg("Sign-in required"));
  }
  if (!hasModel)
    return resolve(msg("No models available", { $context: "Agent setup runtime status" }));
  return "";
}

function stepMeta(step: (typeof SETUP_STEPS)[number]): {
  readonly header: string;
  readonly question: string;
} {
  switch (step) {
    case "runtime":
      return {
        header: msg("Runtime", { $context: "Agent setup step: the program that runs the Agent" }),
        question: msg("Choose a runtime"),
      };
    case "workspace":
      return { header: msg("Default project"), question: msg("Choose a default project") };
    case "name":
      return { header: msg("Name"), question: msg("Give the Agent a name") };
    case "duty":
      return { header: msg("Role"), question: msg("What is this Agent mainly responsible for?") };
  }
}

export type ClubAgentSetupRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly agentId: string;
}>;

export function ClubAgentSetupScreen(props: ClubAgentSetupRouteProps) {
  const resolveNoProjectText = useMessages();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const agentId = props.route.params.agentId;
  const navigation = useNavigation();
  const palette = useClubMobilePalette();
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const keyboardShowing = useSoftKeyboardShowing();
  const { environments } = useWorkspaceState();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const projects = useProjects();
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const writableEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const settingsWritableEnvironments = useEnvironmentsWithScope(
    environments,
    AuthSettingsWriteScope,
  );
  const providersManageableEnvironments = useEnvironmentsWithScope(
    environments,
    AuthProvidersManageScope,
  );

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const mutateProvider = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
  });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });

  const agent = config?.settings.clubAgents[agentId];
  const providers = config?.providers ?? [];
  const settings = config?.settings;
  const managedPolicy = config?.managedPolicy;
  const environmentLabel = config?.environment.label ?? gt("this machine");
  const acpRegistryAllowed = isAcpRegistryAllowedByPolicy(managedPolicy);
  const scratchWorkspaceRoot = config?.scratchWorkspaceRoot ?? null;
  const supportsNoProject = scratchWorkspaceRoot !== null;
  const allEnvProjects = useMemo(
    () => filterSelectableClubProjects(projects, environmentId, scratchWorkspaceRoot),
    [projects, environmentId, scratchWorkspaceRoot],
  );
  const currentProjects = useMemo(() => {
    const active = allEnvProjects.filter((project) => !project.archivedAt);
    const activeInstanceId = agent?.modelSelection?.instanceId;
    const runtimeProjectIds = new Set<ProjectId>();
    if (activeInstanceId) {
      for (const thread of threads) {
        if (
          thread.environmentId === environmentId &&
          !thread.archivedAt &&
          !thread.deletedAt &&
          thread.modelSelection.instanceId === activeInstanceId
        ) {
          runtimeProjectIds.add(thread.projectId);
        }
      }
    }
    // 对齐桌面端：优先推荐顶层项目目录，过滤或后置 worktree / apps/server 等嵌套子目录。
    return rankClubProjectDirectories(active, {
      preferredIds: runtimeProjectIds,
      excludeNested: true,
    });
  }, [allEnvProjects, environmentId, agent?.modelSelection?.instanceId, threads]);
  const canEdit = settingsWritableEnvironments.has(environmentId);
  const canOperate = writableEnvironments.has(environmentId);
  const canManageProviders = providersManageableEnvironments.has(environmentId);

  const hasExistingDm = useMemo(
    () =>
      threads.some(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.club?.kind === "dm" &&
          thread.club.agentId === agentId &&
          thread.deletedAt === null &&
          thread.linkOrigin === null,
      ),
    [threads, environmentId, agentId],
  );

  const step = agent?.setupStep && agent.setupStep !== "done" ? agent.setupStep : null;
  const stepIndex = step ? SETUP_STEPS.indexOf(step) : -1;
  const minStepIndex = hasExistingDm ? SETUP_STEPS.indexOf("name") : 0;

  const [selectedValue, setSelectedValue] = useState("");
  const [customText, setCustomText] = useState("");
  const [stateStepKey, setStateStepKey] = useState("");
  const [confirmed, setConfirmed] = useState<readonly ConfirmedAnswer[]>([]);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const autoRefreshedKeyRef = useRef<string | null>(null);
  const refreshRuntimes = async (options?: { readonly silent?: boolean }) => {
    if (refreshingRef.current || !canManageProviders) return;
    refreshingRef.current = true;
    setRefreshing(true);
    const result = await refreshProviders({
      environmentId,
      input: { reloadSecrets: true },
    }).finally(() => {
      refreshingRef.current = false;
      setRefreshing(false);
    });
    if (!options?.silent && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(gt("Refresh failed"), String(squashAtomCommandFailure(result)));
    }
  };
  const [busy, setBusy] = useState(false);
  const [enablingId, setEnablingId] = useState<ProviderInstanceId | null>(null);
  const [addRuntimeOpen, setAddRuntimeOpen] = useState(false);
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const busyRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs one provider discovery scan when entering the runtime setup step
  useEffect(() => {
    if (step !== "runtime" || !canManageProviders || !config) return;
    const refreshKey = `${environmentId}:${agentId}`;
    if (autoRefreshedKeyRef.current === refreshKey) return;
    autoRefreshedKeyRef.current = refreshKey;
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    void refreshProviders({
      environmentId,
      input: { reloadSecrets: true },
    }).finally(() => {
      refreshingRef.current = false;
      setRefreshing(false);
    });
  }, [step, canManageProviders, config, environmentId, agentId, refreshProviders]);

  const stepKey = `${agentId}:${step ?? "done"}`;
  if (stateStepKey !== stepKey && agent) {
    setStateStepKey(stepKey);
    if (step === "runtime") {
      setSelectedValue(agent.modelSelection?.instanceId ?? "");
      setCustomText("");
    } else if (step === "workspace") {
      const matched = allEnvProjects.some((project) => project.id === agent.defaultProjectId);
      setSelectedValue(matched ? (agent.defaultProjectId ?? "") : "");
      setCustomText("");
    } else if (step === "name") {
      setSelectedValue("");
      setCustomText(agent.name ?? "");
    } else if (step === "duty") {
      const matchedPreset = DUTY_PRESETS.find((item) => item.description === agent.description);
      setSelectedValue(matchedPreset ? matchedPreset.description : "");
      setCustomText(matchedPreset ? "" : (agent.description ?? ""));
    }
  }

  const { available: availableRuntimes, more: moreRuntimes } = useMemo(() => {
    if (!config || !settings) return { available: [], more: [] };
    const list = providers.map((provider) => {
      const explicitlyDisabled = isProviderExplicitlyDisabled(settings, provider.instanceId);
      const disabled = explicitlyDisabled || !provider.enabled;
      const canEnable = canManageProviders && disabled && provider.availability !== "unavailable";
      const modelOptions =
        provider.installed &&
        provider.enabled &&
        !explicitlyDisabled &&
        provider.status !== "error" &&
        provider.availability !== "unavailable" &&
        provider.auth.status !== "unauthenticated"
          ? buildModelOptions(
              config,
              agent?.modelSelection?.instanceId === provider.instanceId
                ? agent.modelSelection
                : null,
              provider.instanceId,
              null,
            ).filter((option) => !option.isUnavailable)
          : [];
      const defaultOption =
        modelOptions.find((option) => option.selection.model === agent?.modelSelection?.model) ??
        modelOptions.find((option) => option.isDefault) ??
        modelOptions[0] ??
        null;
      const description = describeRuntime(
        provider,
        explicitlyDisabled,
        defaultOption !== null,
        messages,
      );
      const ready = !description && defaultOption !== null;
      return {
        provider,
        explicitlyDisabled,
        canEnable,
        ready,
        description,
        selection: defaultOption?.selection ?? null,
        label: provider.displayName ?? provider.driver,
      };
    });
    return partitionOnboardingRuntimes(list, managedPolicy);
  }, [config, settings, providers, managedPolicy, canManageProviders, agent, messages]);
  const runtimeCandidates = useMemo(
    () => [...availableRuntimes, ...moreRuntimes],
    [availableRuntimes, moreRuntimes],
  );

  const runAction = async (errorTitle: string, action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      Dialog.alert(
        errorTitle,
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    busyRef.current = false;
    setBusy(false);
  };

  const openAgentDm = async (saved: ClubAgent) => {
    if (!saved.modelSelection || !clubAgentHasWorkspace(saved, supportsNoProject)) return;
    const threadId = ThreadId.make(agentId);
    const ref = scopeThreadRef(environmentId, threadId);
    if (!hasExistingDm && canOperate) {
      let projectId = saved.defaultProjectId;
      if (projectId === null) {
        const scratch = await openScratch({ environmentId, input: {} });
        if (scratch._tag === "Failure") {
          if (!isAtomCommandInterrupted(scratch)) {
            const error = squashAtomCommandFailure(scratch);
            Dialog.alert(
              gt("Couldn't open the direct chat"),
              error instanceof Error
                ? error.message
                : gt("Couldn't prepare the no-project thread workspace."),
            );
          }
          return;
        }
        projectId = scratch.value.id;
      }
      const created = await createThread({
        environmentId,
        input: {
          threadId,
          projectId,
          title: saved.name,
          modelSelection: saved.modelSelection,
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          club: { kind: "dm", agentId },
        },
      });
      if (created._tag === "Failure" && !isAtomCommandInterrupted(created)) {
        const error = squashAtomCommandFailure(created);
        Dialog.alert(
          gt("Couldn't open the direct chat"),
          error instanceof Error ? error.message : gt("Couldn't create the Agent direct chat."),
        );
        return;
      }
      await waitForThreadShell(ref);
    }
    navigation.dispatch(StackActions.replace("Thread", { environmentId, threadId }));
  };

  const enableRuntime = async (provider: ServerProvider) => {
    if (!settings) return;
    const { mutation, patch } = planProviderEnabledChange(settings, provider, true);
    const result = await mutateProvider({
      environmentId,
      input: {
        patch,
        providerInstanceMutation: mutation,
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      throw squashAtomCommandFailure(result);
    }
  };

  const handleEnableRuntimeInline = (provider: ServerProvider) => {
    if (!canManageProviders) return;
    void runAction(gt("Couldn't enable the runtime"), async () => {
      setEnablingId(provider.instanceId);
      await enableRuntime(provider).finally(() => setEnablingId(null));
      setSelectedValue(provider.instanceId);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    });
  };

  const handleSubmit = (skip = false) => {
    if (!agent || !step) return;
    void runAction(gt("Couldn't save the Agent configuration"), async () => {
      let patch: Partial<ClubAgent>;
      let confirmedText = "";

      if (step === "runtime") {
        const candidate = runtimeCandidates.find(
          (item) => item.provider.instanceId === selectedValue,
        );
        if (!candidate) return;
        if (candidate.canEnable) {
          await enableRuntime(candidate.provider);
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          return;
        }
        if (!candidate.ready || !candidate.selection) {
          navigation.navigate("SettingsProviderAccounts", {
            environmentId,
            instanceId: candidate.provider.instanceId,
          });
          return;
        }
        patch = {
          modelSelection: candidate.selection,
          setupStep: "workspace",
        };
        confirmedText = candidate.label;
      } else if (step === "workspace") {
        const trimmedPath = customText.trim();
        let project = allEnvProjects.find((item) => item.id === selectedValue);
        let projectId: ProjectId | null | undefined = project?.id;

        if (selectedValue === CLUB_AGENT_NO_PROJECT_VALUE && !trimmedPath) {
          if (!supportsNoProject) {
            Dialog.alert(
              gt("No-project mode not supported"),
              gt("This environment hasn't enabled no-project threads."),
            );
            return;
          }
          confirmedText = resolveNoProjectText(CLUB_AGENT_NO_PROJECT_MESSAGE);
          patch = { defaultProjectId: null, setupStep: "name" };
        } else {
          if (trimmedPath) {
            const resolved = resolveAddProjectPath({
              rawPath: trimmedPath,
              currentProjectCwd:
                allEnvProjects.find((item) => item.id === agent.defaultProjectId)?.workspaceRoot ??
                null,
              platform: config?.environment.platform.os === "windows" ? "Windows" : "macOS",
            });
            if (!resolved.ok) {
              Dialog.alert(gt("Invalid working directory"), resolved.error);
              return;
            }
            confirmedText = resolved.path;
            project =
              findExistingAddProject({
                projects,
                environmentId,
                path: resolved.path,
              }) ?? undefined;
            if (project && isScratchProject(project, scratchWorkspaceRoot)) {
              confirmedText = resolveNoProjectText(CLUB_AGENT_NO_PROJECT_MESSAGE);
              projectId = null;
            } else {
              projectId = project?.id;
              if (!project) {
                const newId = ProjectId.make(uuidv4());
                const command = buildProjectCreateCommand({
                  commandId: CommandId.make(uuidv4()),
                  projectId: newId,
                  workspaceRoot: resolved.path,
                });
                const created = await createProject({
                  environmentId,
                  input: {
                    commandId: command.commandId,
                    projectId: command.projectId,
                    title: command.title,
                    workspaceRoot: command.workspaceRoot,
                    createWorkspaceRootIfMissing: true,
                    defaultModelSelection: null,
                  },
                });
                if (created._tag === "Failure") {
                  if (isAtomCommandInterrupted(created)) return;
                  throw squashAtomCommandFailure(created);
                }
                projectId = newId;
              }
            }
          }
          if (projectId === undefined) return;
          if (projectId !== null) {
            confirmedText = confirmedText || project?.workspaceRoot || project?.title || "";
            if (project?.archivedAt != null) {
              const restored = await updateProject({
                environmentId,
                input: { projectId, archived: false },
              });
              if (restored._tag === "Failure") {
                if (isAtomCommandInterrupted(restored)) return;
                throw squashAtomCommandFailure(restored);
              }
            }
          }
          patch = { defaultProjectId: projectId, setupStep: "name" };
        }
      } else if (step === "name") {
        const nextName = skip ? agent.name : customText.trim();
        if (!nextName) return;
        patch = { name: nextName, setupStep: "duty" };
        confirmedText = nextName;
      } else {
        const nextDuty = skip ? "" : customText.trim() || selectedValue;
        patch = { description: nextDuty, setupStep: "done" };
        confirmedText = skip
          ? gt("Skipped")
          : (() => {
              const preset = DUTY_PRESETS.find((item) => item.description === nextDuty);
              return preset ? messages(preset.label) : nextDuty;
            })();
      }

      const result = await updateSettings({
        environmentId,
        input: {
          patch: {
            clubAgents: {
              [agentId]: { ...patch, expectedSetupStep: step },
            },
          },
        },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }

      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const saved = result.value.clubAgents[agentId];
      if (saved && saved.setupStep === patch.setupStep) {
        const meta = stepMeta(step);
        setConfirmed((current) => [
          ...current.filter((item) => SETUP_STEPS.indexOf(item.step) < stepIndex),
          {
            step,
            header: meta.header,
            question: meta.question,
            value: confirmedText,
          },
        ]);
      }
      if (
        saved &&
        saved.setupStep === "done" &&
        saved.modelSelection &&
        clubAgentHasWorkspace(saved, supportsNoProject)
      ) {
        await openAgentDm(saved);
      }
    });
  };

  const handlePrevious = () => {
    if (!step || stepIndex <= minStepIndex) return;
    const previousStep = SETUP_STEPS[stepIndex - 1]!;
    void runAction(gt("Couldn't go back to the previous question"), async () => {
      const result = await updateSettings({
        environmentId,
        input: {
          patch: {
            clubAgents: {
              [agentId]: { setupStep: previousStep, expectedSetupStep: step },
            },
          },
        },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }
      const saved = result.value.clubAgents[agentId];
      if (
        saved?.setupStep === previousStep &&
        previousStep === "workspace" &&
        saved.defaultProjectId === null &&
        supportsNoProject
      ) {
        setStateStepKey(`${agentId}:workspace`);
        setSelectedValue(CLUB_AGENT_NO_PROJECT_VALUE);
        setCustomText("");
      }
      setConfirmed((current) =>
        current.filter((item) => SETUP_STEPS.indexOf(item.step) < stepIndex - 1),
      );
    });
  };

  const handleDeleteDraft = () => {
    if (!agent || !canEdit) return;
    Dialog.confirm({
      title: gt('Delete Agent draft "{name}"?', { name: agent.name }),
      message: gt("Deleting clears the current configuration draft."),
      confirmText: gt("Delete draft"),
      cancelText: gt("Keep configuring"),
      destructive: true,
      onConfirm: () => {
        void runAction(gt("Couldn't delete the Agent draft"), async () => {
          const threadId = ThreadId.make(agentId);
          if (hasExistingDm) {
            await deleteThread({
              environmentId,
              input: { threadId, onlyIfUnused: true },
            });
          }
          const result = await updateSettings({
            environmentId,
            input: { patch: { clubAgents: { [agentId]: null } } },
          });
          if (result._tag === "Failure") {
            if (isAtomCommandInterrupted(result)) return;
            throw squashAtomCommandFailure(result);
          }
          if (navigation.canGoBack()) navigation.goBack();
          else navigation.dispatch(StackActions.replace("Home"));
        });
      },
    });
  };

  const canSubmit = (() => {
    if (!step || busy) return false;
    if (step === "runtime") return Boolean(selectedValue);
    if (step === "workspace") return Boolean(selectedValue || customText.trim());
    if (step === "name") return customText.trim().length > 0;
    return Boolean(selectedValue || customText.trim());
  })();

  const meta = step ? stepMeta(step) : null;

  return (
    <View style={[styles.screen, { backgroundColor: palette.canvas }]}>
      <AppBar
        title={agent?.name ?? gt("Configure Agent")}
        surfaceColor={palette.canvas}
        menus={
          canEdit && agent
            ? [
                {
                  title: gt("More"),
                  icon: "ellipsis",
                  items: [
                    {
                      id: "delete-draft",
                      title: gt("Delete draft"),
                      icon: "trash",
                      destructive: true,
                      disabled: busy,
                      onPress: handleDeleteDraft,
                    },
                  ],
                },
              ]
            : undefined
        }
        hideBottomBorder
      />
      <KeyboardAvoidingView automaticOffset behavior="padding" style={styles.flex}>
        {!agent ? (
          <View style={styles.centerState}>
            <Text style={[styles.centerTitle, { color: palette.ink }]}>
              {gt("Agent not found")}
            </Text>
            <Text style={[styles.centerSubtitle, { color: palette.muted }]}>
              {gt("Make sure its machine is connected, or go back and try again.")}
            </Text>
          </View>
        ) : !step ? (
          <View style={styles.centerState}>
            <ClubAvatar
              environmentId={environmentId}
              avatarId={agentId}
              avatarUrl={agent.avatarUrl}
              name={agent.name}
              size={72}
            />
            <Text style={[styles.centerTitle, { color: palette.ink }]}>{agent.name}</Text>
            <Text style={[styles.centerSubtitle, { color: palette.muted }]}>
              {gt("Agent is set up")}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void openAgentDm(agent)}
              style={[styles.primaryButton, { backgroundColor: palette.ink }]}
            >
              <Text style={[styles.primaryButtonLabel, { color: palette.canvas }]}>
                {gt("Open direct chat")}
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            <NativeScrollView
              style={{ backgroundColor: palette.canvas }}
              contentInsetAdjustmentBehavior="automatic"
              contentContainerStyle={[
                styles.scrollContent,
                { paddingBottom: Math.max(insets.bottom, 20) + 24 },
              ]}
              keyboardShouldPersistTaps="handled"
            >
              <View style={styles.agentIntro}>
                <ClubAvatar
                  environmentId={environmentId}
                  avatarId={agentId}
                  avatarUrl={agent.avatarUrl}
                  name={agent.name}
                  size={60}
                />
                <View style={styles.agentIntroText}>
                  <Text style={[styles.agentName, { color: palette.ink }]}>{agent.name}</Text>
                  <Text style={[styles.stepCounter, { color: palette.muted }]}>
                    {gt("Step {step} of {total} · {header}", {
                      step: stepIndex + 1,
                      total: SETUP_STEPS.length,
                      header: meta ? messages(meta.header) : "",
                    })}
                  </Text>
                </View>
              </View>

              {confirmed.map((item) => (
                <View
                  key={item.step}
                  style={[
                    styles.confirmedCard,
                    { backgroundColor: palette.surface, borderColor: palette.hair },
                  ]}
                >
                  <View style={styles.confirmedHeader}>
                    <SymbolView
                      name="checkmark.circle.fill"
                      size={15}
                      tintColor={palette.statusDone}
                    />
                    <Text style={[styles.confirmedLabel, { color: palette.muted }]}>
                      {messages(item.header)}
                    </Text>
                  </View>
                  <Text style={[styles.confirmedValue, { color: palette.ink }]}>{item.value}</Text>
                </View>
              ))}

              <View
                style={[
                  styles.questionCard,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                <Text style={[styles.questionTitle, { color: palette.ink }]}>
                  {meta ? messages(meta.question) : null}
                </Text>

                {step === "runtime" ? (
                  <View style={styles.optionList}>
                    <View style={styles.runtimeSectionHeader}>
                      <Text style={[styles.runtimeSectionLabel, { color: palette.muted }]}>
                        {gt("Available now")}
                      </Text>
                      {canManageProviders ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy || refreshing}
                          hitSlop={
                            Platform.OS === "android"
                              ? { top: 10, bottom: 10, left: 6, right: 6 }
                              : { top: 8, bottom: 8, left: 6, right: 6 }
                          }
                          onPress={() => void refreshRuntimes()}
                          style={styles.refreshActionButton}
                        >
                          {refreshing ? (
                            <ActivityIndicator size="small" color={palette.statusRunning} />
                          ) : (
                            <Text
                              style={[styles.refreshActionLabel, { color: palette.statusRunning }]}
                            >
                              {gt("Rescan")}
                            </Text>
                          )}
                        </Pressable>
                      ) : null}
                    </View>
                    {availableRuntimes.length === 0 ? (
                      <Text style={[styles.hintText, { color: palette.muted }]}>
                        {refreshing
                          ? gt("Scanning installed runtimes on {machine}…", {
                              machine: environmentLabel,
                            })
                          : gt("No ready runtimes")}
                      </Text>
                    ) : (
                      availableRuntimes.map((candidate) => {
                        const active = selectedValue === candidate.provider.instanceId;
                        return (
                          <Pressable
                            key={candidate.provider.instanceId}
                            accessibilityRole="button"
                            onPress={() => setSelectedValue(candidate.provider.instanceId)}
                            style={[
                              styles.optionCard,
                              {
                                backgroundColor: active ? palette.surfaceRaised : palette.canvas,
                                borderColor: active ? palette.ink : palette.hair,
                              },
                            ]}
                          >
                            <ProviderIcon
                              provider={candidate.provider.driver}
                              iconUrl={candidate.provider.iconUrl}
                              size={18}
                            />
                            <View style={styles.optionCopy}>
                              <Text style={[styles.optionTitle, { color: palette.ink }]}>
                                {candidate.label}
                              </Text>
                              {candidate.description ? (
                                <Text style={[styles.optionSub, { color: palette.muted }]}>
                                  {candidate.description}
                                </Text>
                              ) : candidate.selection ? (
                                <Text style={[styles.optionSub, { color: palette.muted }]}>
                                  {candidate.selection.model}
                                </Text>
                              ) : null}
                            </View>
                            {active ? (
                              <SymbolView name="checkmark" size={16} tintColor={palette.ink} />
                            ) : null}
                          </Pressable>
                        );
                      })
                    )}

                    {moreRuntimes.length > 0 || (canManageProviders && acpRegistryAllowed) ? (
                      <View style={styles.moreRuntimesSection}>
                        <Text style={[styles.runtimeSectionLabel, { color: palette.muted }]}>
                          {gt("More runtimes")}
                        </Text>
                        {moreRuntimes.map((candidate) => {
                          const enabling = enablingId === candidate.provider.instanceId;
                          const active = selectedValue === candidate.provider.instanceId;
                          return (
                            <Pressable
                              key={candidate.provider.instanceId}
                              accessibilityRole="button"
                              disabled={busy}
                              onPress={() => {
                                if (candidate.canEnable) {
                                  handleEnableRuntimeInline(candidate.provider);
                                } else {
                                  setSelectedValue(candidate.provider.instanceId);
                                }
                              }}
                              style={[
                                styles.optionCard,
                                {
                                  backgroundColor: active ? palette.surfaceRaised : palette.canvas,
                                  borderColor: active ? palette.ink : palette.hair,
                                },
                              ]}
                            >
                              <ProviderIcon
                                provider={candidate.provider.driver}
                                iconUrl={candidate.provider.iconUrl}
                                size={18}
                              />
                              <View style={styles.optionCopy}>
                                <Text style={[styles.optionTitle, { color: palette.ink }]}>
                                  {candidate.label}
                                </Text>
                                <Text style={[styles.optionSub, { color: palette.muted }]}>
                                  {candidate.provider.installed
                                    ? gt("Disabled")
                                    : candidate.description || gt("Disabled")}
                                </Text>
                              </View>
                              {enabling ? (
                                <ActivityIndicator size="small" color={palette.ink} />
                              ) : candidate.canEnable ? (
                                <Text
                                  style={[styles.enableBadgeText, { color: palette.statusRunning }]}
                                >
                                  {gt("Enable")}
                                </Text>
                              ) : active ? (
                                <SymbolView name="checkmark" size={16} tintColor={palette.ink} />
                              ) : null}
                            </Pressable>
                          );
                        })}
                        {canManageProviders && acpRegistryAllowed ? (
                          <Pressable
                            accessibilityRole="button"
                            disabled={busy}
                            onPress={() => setAddRuntimeOpen(true)}
                            style={[
                              styles.optionCard,
                              {
                                backgroundColor: palette.canvas,
                                borderColor: palette.hair,
                              },
                            ]}
                          >
                            <SymbolView name="plus" size={17} tintColor={palette.statusRunning} />
                            <View style={styles.optionCopy}>
                              <Text style={[styles.optionTitle, { color: palette.ink }]}>
                                {gt("Add from ACP Registry or local command")}
                              </Text>
                              <Text style={[styles.optionSub, { color: palette.muted }]}>
                                {gt("Search ACP or enter command")}
                              </Text>
                            </View>
                            <SymbolView name="chevron.right" size={14} tintColor={palette.muted} />
                          </Pressable>
                        ) : null}
                      </View>
                    ) : null}

                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        navigation.navigate("SettingsProviderAccounts", { environmentId })
                      }
                      style={styles.manageRuntimeRow}
                    >
                      <SymbolView name="slider.horizontal.3" size={15} tintColor={palette.muted} />
                      <Text style={[styles.manageRuntimeText, { color: palette.muted }]}>
                        {gt("Manage runtimes")}
                      </Text>
                    </Pressable>

                    {settings ? (
                      <AddRuntimeModal
                        visible={addRuntimeOpen}
                        environmentId={environmentId}
                        environmentLabel={environmentLabel}
                        providers={providers}
                        settings={settings}
                        managedPolicy={managedPolicy}
                        canManageProviders={canManageProviders}
                        showBuiltInTab={false}
                        onAdded={(instanceId) => setSelectedValue(instanceId)}
                        onClose={() => setAddRuntimeOpen(false)}
                      />
                    ) : null}
                  </View>
                ) : null}

                {step === "workspace" ? (
                  <View style={styles.optionList}>
                    {supportsNoProject ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          setSelectedValue(CLUB_AGENT_NO_PROJECT_VALUE);
                          setCustomText("");
                        }}
                        style={[
                          styles.optionCard,
                          {
                            backgroundColor:
                              selectedValue === CLUB_AGENT_NO_PROJECT_VALUE &&
                              customText.trim() === ""
                                ? palette.surfaceRaised
                                : palette.canvas,
                            borderColor:
                              selectedValue === CLUB_AGENT_NO_PROJECT_VALUE &&
                              customText.trim() === ""
                                ? palette.ink
                                : palette.hair,
                          },
                        ]}
                      >
                        <SymbolView name="text.bubble" size={17} tintColor={palette.muted} />
                        <View style={styles.optionCopy}>
                          <Text
                            numberOfLines={1}
                            style={[styles.optionTitle, { color: palette.ink }]}
                          >
                            {resolveNoProjectText(CLUB_AGENT_NO_PROJECT_MESSAGE)}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={[styles.optionSub, { color: palette.muted }]}
                          >
                            {resolveNoProjectText(CLUB_AGENT_NO_PROJECT_DESCRIPTION_MESSAGE)}
                          </Text>
                        </View>
                        {selectedValue === CLUB_AGENT_NO_PROJECT_VALUE &&
                        customText.trim() === "" ? (
                          <SymbolView name="checkmark" size={16} tintColor={palette.ink} />
                        ) : null}
                      </Pressable>
                    ) : null}
                    {currentProjects.map((project) => {
                      const active = selectedValue === project.id && customText.trim() === "";
                      return (
                        <Pressable
                          key={project.id}
                          accessibilityRole="button"
                          onPress={() => {
                            setSelectedValue(project.id);
                            setCustomText("");
                          }}
                          style={[
                            styles.optionCard,
                            {
                              backgroundColor: active ? palette.surfaceRaised : palette.canvas,
                              borderColor: active ? palette.ink : palette.hair,
                            },
                          ]}
                        >
                          <SymbolView name="folder" size={17} tintColor={palette.muted} />
                          <View style={styles.optionCopy}>
                            <Text
                              numberOfLines={1}
                              style={[styles.optionTitle, { color: palette.ink }]}
                            >
                              {project.title}
                            </Text>
                            <MiddleTruncateText
                              value={project.workspaceRoot}
                              kind="path"
                              approxCharWidth={7.2}
                              style={[styles.optionSub, { color: palette.muted }]}
                            />
                          </View>
                          {active ? (
                            <SymbolView name="checkmark" size={16} tintColor={palette.ink} />
                          ) : null}
                        </Pressable>
                      );
                    })}
                    <View style={styles.customField}>
                      <View style={styles.workspaceFieldHeader}>
                        <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                          {gt(
                            "Or browse / type a project directory on the machine (created if missing)",
                          )}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          hitSlop={
                            Platform.OS === "android"
                              ? { top: 10, bottom: 10, left: 6, right: 6 }
                              : { top: 8, bottom: 8, left: 6, right: 6 }
                          }
                          onPress={() => setDirectoryPickerOpen(true)}
                          style={styles.browseDirButton}
                        >
                          <Text style={[styles.browseDirLabel, { color: palette.statusRunning }]}>
                            {gt("Browse directories")}
                          </Text>
                        </Pressable>
                      </View>
                      <TextInput
                        accessibilityLabel={gt("Default project path")}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder={gt("e.g. {path}", { path: "~/workspace/my-agent" })}
                        placeholderTextColor={palette.muted}
                        value={customText}
                        onChangeText={(value) => {
                          setCustomText(value);
                          if (value.trim()) setSelectedValue("");
                        }}
                        style={[
                          styles.textInput,
                          {
                            color: palette.ink,
                            backgroundColor: palette.canvas,
                            borderColor: palette.hair,
                          },
                        ]}
                      />
                    </View>
                    <ClubProjectDirectoryModal
                      visible={directoryPickerOpen}
                      environmentId={environmentId}
                      initialPath={
                        customText.trim() ||
                        currentProjects.find((item) => item.id === selectedValue)?.workspaceRoot ||
                        "~"
                      }
                      onSelect={(selectedPath) => {
                        setCustomText(selectedPath);
                        setSelectedValue("");
                      }}
                      onClose={() => setDirectoryPickerOpen(false)}
                    />
                  </View>
                ) : null}

                {step === "name" ? (
                  <View style={styles.customField}>
                    <TextInput
                      accessibilityLabel={gt("Agent name")}
                      autoFocus
                      clearButtonMode="while-editing"
                      placeholder={gt("Enter Agent name")}
                      placeholderTextColor={palette.muted}
                      value={customText}
                      onChangeText={setCustomText}
                      onSubmitEditing={() => {
                        if (canSubmit) handleSubmit(false);
                      }}
                      returnKeyType="done"
                      style={[
                        styles.textInput,
                        {
                          color: palette.ink,
                          backgroundColor: palette.canvas,
                          borderColor: palette.hair,
                        },
                      ]}
                    />
                  </View>
                ) : null}

                {step === "duty" ? (
                  <View style={styles.optionList}>
                    {DUTY_PRESETS.map((preset) => {
                      const active =
                        selectedValue === preset.description && customText.trim() === "";
                      return (
                        <Pressable
                          key={preset.id}
                          accessibilityRole="button"
                          onPress={() => {
                            setSelectedValue(preset.description);
                            setCustomText("");
                          }}
                          style={[
                            styles.optionCard,
                            {
                              backgroundColor: active ? palette.surfaceRaised : palette.canvas,
                              borderColor: active ? palette.ink : palette.hair,
                            },
                          ]}
                        >
                          <View style={styles.optionCopy}>
                            <Text style={[styles.optionTitle, { color: palette.ink }]}>
                              {messages(preset.label)}
                            </Text>
                            <Text style={[styles.optionSub, { color: palette.muted }]}>
                              {messages(preset.displayDescription)}
                            </Text>
                          </View>
                          {active ? (
                            <SymbolView name="checkmark" size={16} tintColor={palette.ink} />
                          ) : null}
                        </Pressable>
                      );
                    })}
                    <View style={styles.customField}>
                      <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                        {gt("Or write a custom role")}
                      </Text>
                      <TextInput
                        accessibilityLabel={gt("Custom role")}
                        multiline
                        placeholder={gt(
                          "Describe what this Agent handles and how it prefers to work…",
                        )}
                        placeholderTextColor={palette.muted}
                        value={customText}
                        onChangeText={(value) => {
                          setCustomText(value);
                          if (value.trim()) setSelectedValue("");
                        }}
                        style={[
                          styles.textArea,
                          {
                            color: palette.ink,
                            backgroundColor: palette.canvas,
                            borderColor: palette.hair,
                          },
                        ]}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            </NativeScrollView>

            <View
              style={[
                styles.footerBar,
                {
                  backgroundColor: palette.surface,
                  borderTopColor: palette.hair,
                  paddingBottom: keyboardShowing ? 10 : Math.max(insets.bottom, 12),
                },
              ]}
            >
              {stepIndex > minStepIndex ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={handlePrevious}
                  style={[styles.secondaryButton, { borderColor: palette.hair }]}
                >
                  <Text style={[styles.secondaryButtonLabel, { color: palette.ink }]}>
                    {gt("Previous")}
                  </Text>
                </Pressable>
              ) : null}
              {step === "name" || step === "duty" ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => handleSubmit(true)}
                  style={[styles.secondaryButton, { borderColor: palette.hair }]}
                >
                  <Text style={[styles.secondaryButtonLabel, { color: palette.muted }]}>
                    {gt("Skip")}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                disabled={!canSubmit}
                onPress={() => handleSubmit(false)}
                style={[
                  styles.primaryButton,
                  styles.footerPrimary,
                  {
                    backgroundColor: canSubmit ? palette.ink : palette.surfaceRaised,
                  },
                ]}
              >
                {busy ? (
                  <ActivityIndicator size="small" color={palette.canvas} />
                ) : (
                  <Text
                    style={[
                      styles.primaryButtonLabel,
                      { color: canSubmit ? palette.canvas : palette.muted },
                    ]}
                  >
                    {step === "duty" ? gt("Finish setup") : gt("Next")}
                  </Text>
                )}
              </Pressable>
            </View>
          </>
        )}
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  scrollContent: { paddingHorizontal: 16, paddingTop: 12, gap: 12 },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 10,
  },
  centerTitle: { fontSize: CLUB_FONT_SIZE.headline, fontWeight: "600" },
  centerSubtitle: { fontSize: CLUB_FONT_SIZE.footnote, textAlign: "center" },
  agentIntro: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingVertical: 4,
  },
  agentIntroText: { flex: 1, minWidth: 0, gap: 2 },
  agentName: { fontSize: CLUB_FONT_SIZE.headline, fontWeight: "700" },
  stepCounter: { fontSize: CLUB_FONT_SIZE.label },
  confirmedCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 4,
  },
  confirmedHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  confirmedLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  confirmedValue: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "500" },
  questionCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 14,
  },
  questionTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "700" },
  optionList: { gap: 10 },
  runtimeSectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  runtimeSectionLabel: {
    fontSize: CLUB_FONT_SIZE.caption,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  refreshActionButton: {
    minHeight: 28,
    paddingHorizontal: 6,
    justifyContent: "center",
  },
  refreshActionLabel: {
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "600",
  },
  moreRuntimesSection: {
    marginTop: 6,
    gap: 10,
  },
  enableBadgeText: {
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "600",
  },
  optionCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  optionCopy: { flex: 1, minWidth: 0, gap: 3 },
  optionTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  optionSub: { fontSize: CLUB_FONT_SIZE.label, lineHeight: 18 },
  manageRuntimeRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minHeight: Platform.OS === "android" ? 48 : 44,
    gap: 6,
    paddingVertical: 8,
  },
  manageRuntimeText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "500" },
  hintText: { fontSize: CLUB_FONT_SIZE.footnote, lineHeight: 20 },
  customField: { gap: 6, marginTop: 4 },
  workspaceFieldHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  browseDirButton: {
    minHeight: 28,
    paddingHorizontal: 6,
    justifyContent: "center",
  },
  browseDirLabel: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "600" },
  fieldLabel: { flex: 1, fontSize: CLUB_FONT_SIZE.label },
  textInput: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: CLUB_FONT_SIZE.body,
  },
  textArea: {
    minHeight: 96,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: CLUB_FONT_SIZE.body,
    textAlignVertical: "top",
  },
  footerBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  secondaryButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryButtonLabel: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  primaryButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 20,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  footerPrimary: { flex: 1 },
  primaryButtonLabel: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
});
