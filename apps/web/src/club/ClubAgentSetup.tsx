import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { ProviderAuthenticationSection } from "../components/settings/ProviderAuthenticationSection";
import { CodexSetupSection } from "../components/settings/CodexSetupSection";
import { readCodexSetupMode } from "../components/settings/CodexSetupSection.logic";
import { useAtomValue } from "@effect/atom-react";
import { primaryServerKeybindingsAtom } from "../state/server";
import { composerSubmissionIntentForKey } from "../composer-logic";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { Trash2Icon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import { ClubRuntimeIcon } from "./ClubRuntimeIcon";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  availableScratchWorkspaceRoot,
  buildProjectCreateCommand,
  findExistingAddProject,
  resolveAddProjectPath,
} from "@t3tools/client-runtime/operations/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  providerInstanceConfigEnabledFlag,
  type ProviderInstanceConfig,
  CommandId,
  ThreadId,
  type ClubAgent,
  type EnvironmentId,
  type ProjectId,
  type ServerProvider,
} from "@t3tools/contracts";
import { ChatHeader } from "../components/chat/ChatHeader";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../components/ComposerPromptEditorTiptap";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "../components/composerContextPresentation";
import {
  ComposerPrimaryActions,
  productQuestionPrimaryAction,
} from "../components/chat/ComposerPrimaryActions";
import { ComposerProductQuestionCard } from "../components/chat/ComposerPendingUserInputPanel";
import {
  ComposerForm,
  ComposerQuestionDock,
  ComposerInputFrame,
  ComposerBody,
  ComposerFooter,
  type ComposerProductQuestion,
} from "../components/chat/ChatComposerPresentation";
import {
  ChatConversationSurface,
  ChatConversationColumn,
  ChatConversationHeader,
  ChatComposerOverlay,
  ChatComposerFrame,
  ChatConversationBody,
} from "../components/chat/ChatConversationLayout";
import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../hooks/useSettings";
import { useEnvironment, useEnvironmentProviders } from "../state/environments";
import {
  readThreadShell,
  useProjects,
  useQuietThreadShells,
  useQuietThreadShell,
  useServerConfigs,
} from "../state/entities";
import { serverEnvironment } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { resolveAppModelSelectionForInstance } from "../modelSelection";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { newProjectId, randomUUID } from "../lib/utils";
import { toastManager } from "../components/ui/toast";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { requestConfirmDialog } from "../confirmDialog";
import { ClubConfirmationCard, type ClubConfirmedAnswer } from "./ClubConfirmationCard";
import { ClubAvatar } from "./ClubAvatar";
import { ClubInboxRowContent } from "./ClubInboxRow";
import {
  buildClubSetupWorkspaceOptions,
  CLUB_AGENT_NO_PROJECT_LABEL,
  CLUB_AGENT_NO_PROJECT_VALUE,
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
} from "./clubAgentWorkspace";
import { useClubProjectFolderPicker } from "./ClubProjectDirectory";
import { retainOpeningClubAgentDm, useOpenClubAgentDm } from "./useOpenClubAgentDm";
import { useEnvironmentScope } from "../state/session";
import { Button } from "../components/ui/button";
import { RefreshIcon } from "../components/ui/refresh-icon";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

declare module "@tanstack/react-router" {
  interface HistoryState {
    clubAgentProviderSetup?: boolean;
    clubAgentWorkspaceSource?: {
      readonly agentId: string;
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly threadId?: ThreadId;
    };
  }
}

const CONFIGURE_RUNTIME = "configure-runtime";
const SETUP_STEPS = ["runtime", "workspace", "name", "duty"] as const;

function trimSetupAnswersBefore(
  entries: ReadonlyArray<ClubConfirmedAnswer>,
  agentId: string,
  stepIndex: number,
): ClubConfirmedAnswer[] {
  const prefix = `${agentId}:`;
  return entries.filter((entry) => {
    if (!entry.id.startsWith(prefix)) return true;
    const entryIndex = SETUP_STEPS.indexOf(
      entry.id.slice(prefix.length) as (typeof SETUP_STEPS)[number],
    );
    return entryIndex >= 0 && entryIndex < stepIndex;
  });
}

// `value` becomes the Agent's saved description, which its prompt reads, so it stays as authored;
// only the shown label and description follow the UI language.
const dutyOptions = [
  {
    label: msg("Research"),
    description: msg(
      "Help me find information, verifying original sources and publication dates first; separate facts from speculation, and give a short conclusion with traceable sources.",
    ),
    value: "帮我查找资料，优先核实原始来源和发布时间；区分事实与推测，给出简短结论和可追溯的出处。",
  },
  {
    label: msg("Write code"),
    description: msg(
      "Help me understand the requirements and existing code, find the root cause first, then implement a simple working solution; run the relevant checks and explain the changes and risks.",
    ),
    value:
      "帮我理解需求和现有代码，先找问题根因，再实现简洁可用的方案；完成相关验证，说明改动和风险。",
  },
  {
    label: msg("Analyze"),
    description: msg(
      "Help me break down the problem and check the key data and assumptions; state the conclusion first, then the reasoning, trade-offs, and uncertainties.",
    ),
    value: "帮我拆解问题，核对关键数据和假设；先说清结论，再说明依据、取舍和不确定之处。",
  },
  {
    label: msg("Talk through ideas"),
    description: msg(
      "Discuss ideas with me, first understanding the problem I want to solve; answer naturally and concisely, and ask one key follow-up question when needed.",
    ),
    value: "陪我讨论想法，先理解我想解决的问题；回答自然简洁，需要时提出一个关键追问。",
  },
] as const;

const clubAgentDraftId = (environmentId: EnvironmentId, agentId: string) =>
  DraftId.make(`club-agent:${environmentId}:${agentId}`);

type ClubAgentQuestion = ComposerProductQuestion & {
  signIn: ReactNode;
  onCancelSetup: (() => void) | null;
};

const RUNTIME_ISSUE_LABELS = {
  disabled: msg("Disabled", { $context: "runtime status" }),
  notInstalled: msg("Install it on the Agent’s machine"),
  needsLogin: msg("Sign-in required"),
  unavailable: msg("Unavailable for now"),
  noModel: msg("No models available"),
};

function describeRuntime(
  provider: ServerProvider,
  explicitlyDisabled: boolean,
  hasModel: boolean,
): keyof typeof RUNTIME_ISSUE_LABELS | null {
  if (explicitlyDisabled || !provider.enabled) return "disabled";
  if (!provider.installed) return "notInstalled";
  if (provider.auth.status === "unauthenticated") return "needsLogin";
  if (provider.status === "error" || provider.availability === "unavailable") return "unavailable";
  if (provider.driver === "antigravity" && provider.auth.status === "unknown" && !hasModel) {
    return "needsLogin";
  }
  if (!hasModel) return "noModel";
  return null;
}

export function useClubAgentQuestion(
  environmentId: EnvironmentId,
  agentId?: string,
  onConfigured?: (agent: ClubAgent) => Promise<void>,
): ClubAgentQuestion | null {
  const gt = useGT();
  const resolve = useMessages();
  const layout = useClubWorkspaceLayout();
  const settings = useEnvironmentSettings(environmentId);
  const agent = agentId ? settings.clubAgents[agentId] : undefined;
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const projects = useProjects();
  const threads = useQuietThreadShells();
  const environment = useEnvironment(environmentId);
  const { pickFolder, platform } = useClubProjectFolderPicker(environmentId);
  const workspaceSource = useLocation({
    select: (location) => location.state.clubAgentWorkspaceSource,
  });
  const navigate = useNavigate();
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const deleteThread = useOrchestrationCommand(threadEnvironment.delete, { reportFailure: false });
  const persistProvider = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canCancel = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const createProject = useAtomCommand(projectEnvironment.create);
  const updateProject = useOrchestrationCommand(projectEnvironment.update);
  const key = `${agentId ?? ""}:${agent?.setupStep ?? "done"}`;
  const scratchWorkspaceRoot = availableScratchWorkspaceRoot(
    environment?.connection.phase,
    environment?.serverConfig,
  );
  const supportsNoProject = scratchWorkspaceRoot !== null;
  const currentProjects = filterSelectableClubProjects(
    projects,
    environmentId,
    scratchWorkspaceRoot,
  );
  const currentStep = agent?.setupStep && agent.setupStep !== "done" ? agent.setupStep : null;
  const dutyOptionMatch =
    currentStep === "duty" && dutyOptions.some(({ value }) => value === agent?.description);
  const initialText =
    currentStep === "name"
      ? (agent?.name ?? "")
      : currentStep === "duty" && !dutyOptionMatch
        ? (agent?.description ?? "")
        : "";
  const initialSelected =
    currentStep === "runtime"
      ? (agent?.modelSelection?.instanceId ?? "")
      : currentStep === "workspace"
        ? currentProjects.some((project) => project.id === agent?.defaultProjectId)
          ? (agent?.defaultProjectId ?? "")
          : ""
        : dutyOptionMatch
          ? (agent?.description ?? "")
          : "";
  const [answer, setAnswer] = useState({
    key,
    text: initialText,
    cursor: initialText.length,
    selected: initialSelected,
    touched: false,
  });
  if (answer.key !== key)
    setAnswer({
      key,
      text: initialText,
      cursor: initialText.length,
      selected: initialSelected,
      touched: false,
    });
  const draft =
    answer.key === key
      ? answer
      : {
          key,
          text: initialText,
          cursor: initialText.length,
          selected: initialSelected,
          touched: false,
        };
  // 未手动编辑前持续跟随已保存配置与晚到的项目列表回填。
  const shown = draft.touched
    ? draft
    : {
        key,
        text: initialText,
        cursor: initialText.length,
        selected: initialSelected,
        touched: false,
      };
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const runAction = async (title: string, action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    await (async () => action())()
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title,
          ...(error instanceof Error && error.message ? { description: error.message } : {}),
        });
      })
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  };
  const [scanningRuntimes, setScanningRuntimes] = useState(false);
  const scanningRuntimesRef = useRef(false);
  const autoScannedKeyRef = useRef<string | null>(null);
  const scanRuntimes = async (options?: { readonly silent?: boolean }) => {
    if (scanningRuntimesRef.current || !canManageProviders) return;
    scanningRuntimesRef.current = true;
    setScanningRuntimes(true);
    const result = await refreshProviders({
      environmentId,
      input: { reloadSecrets: true },
    }).finally(() => {
      scanningRuntimesRef.current = false;
      setScanningRuntimes(false);
    });
    if (!options?.silent && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Couldn’t scan runtimes"),
        ...(failure instanceof Error && failure.message ? { description: failure.message } : {}),
      });
    }
  };
  const runtimeStatus = (provider: ServerProvider) => {
    const instance = settings.providerInstances[provider.instanceId];
    const explicitlyDisabled =
      instance?.enabled === false || providerInstanceConfigEnabledFlag(instance?.config) === false;
    const disabled = explicitlyDisabled || !provider.enabled;
    const canEnable = canManageProviders && disabled && provider.availability !== "unavailable";
    return { explicitlyDisabled, canEnable };
  };
  const resolveRuntimeCandidate = (provider: ServerProvider) => {
    const status = runtimeStatus(provider);
    const selectableModel =
      provider.installed &&
      provider.enabled &&
      !status.explicitlyDisabled &&
      provider.status !== "error" &&
      provider.availability !== "unavailable" &&
      provider.auth.status !== "unauthenticated"
        ? resolveAppModelSelectionForInstance(
            provider.instanceId,
            settings,
            providers,
            provider.instanceId === agent?.modelSelection?.instanceId
              ? agent.modelSelection.model
              : null,
          )
        : null;
    const issue = describeRuntime(provider, status.explicitlyDisabled, selectableModel !== null);
    const description = issue ? resolve(RUNTIME_ISSUE_LABELS[issue]) : "";
    const model = !issue ? selectableModel : null;
    const name = provider.displayName ?? provider.driver;
    const label = status.canEnable
      ? gt("Enable {name}", { name })
      : model
        ? name
        : issue === "needsLogin"
          ? gt("Sign in to {name}", { name })
          : gt("Configure {name}", { name });
    const inlineLogin =
      issue === "needsLogin" &&
      canManageProviders &&
      (provider.setup?.canAuthenticate === true || provider.driver === "codex");
    return {
      inlineLogin,
      provider,
      status,
      model,
      ready: model !== null,
      option: {
        label,
        description: inlineLogin ? "" : description,
        value: provider.instanceId,
      },
    };
  };
  const allRuntimeCandidates =
    currentStep === "runtime" ? providers.map(resolveRuntimeCandidate) : [];
  const primaryRuntimeCandidates = [
    ...allRuntimeCandidates.filter((candidate) => candidate.ready),
    ...allRuntimeCandidates.filter((candidate) => candidate.inlineLogin),
  ];
  const shouldAutoScanRuntimes =
    Boolean(agentId) &&
    currentStep === "runtime" &&
    canManageProviders &&
    environment?.serverConfig !== undefined &&
    primaryRuntimeCandidates.length === 0;
  const triggerAutoScanRuntimes = useEffectEvent(() => {
    void scanRuntimes({ silent: true });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs one provider discovery scan when entering runtime setup with no ready runtime
  useEffect(() => {
    if (!shouldAutoScanRuntimes || !agentId) return;
    const scanKey = `${environmentId}:${agentId}`;
    if (autoScannedKeyRef.current === scanKey) return;
    autoScannedKeyRef.current = scanKey;
    triggerAutoScanRuntimes();
  }, [shouldAutoScanRuntimes, environmentId, agentId]);
  const [login, setLogin] = useState<{
    checking: boolean;
    key: string;
    instanceId: ServerProvider["instanceId"];
  } | null>(null);
  const loginKey = environmentId + ":" + key;
  const signingIn =
    login?.key === loginKey && login.instanceId === shown.selected && canManageProviders;
  if (!agentId || !agent?.setupStep || agent.setupStep === "done") return null;
  const step = agent.setupStep;
  const stepIndex = SETUP_STEPS.indexOf(step);
  // 已有私聊线程时其工作目录和运行程序已绑定，仅允许在名字与身份说明之间回退。
  const hasExistingDm = threads.some(
    (thread) =>
      thread.environmentId === environmentId &&
      thread.club?.kind === "dm" &&
      thread.club.agentId === agentId &&
      thread.deletedAt === null &&
      thread.linkOrigin === null,
  );
  const minStepIndex = hasExistingDm ? SETUP_STEPS.indexOf("name") : 0;
  const workspaceContext =
    step === "workspace" &&
    workspaceSource?.agentId === agentId &&
    workspaceSource.environmentId === environmentId
      ? workspaceSource
      : undefined;
  const contextThread = workspaceContext?.threadId
    ? readThreadShell(scopeThreadRef(environmentId, workspaceContext.threadId))
    : null;
  const instanceId = agent.modelSelection?.instanceId;
  const activeProjectIds = new Set<ProjectId>();
  if (step === "workspace" && instanceId) {
    for (const thread of threads) {
      if (
        thread.environmentId === environmentId &&
        thread.archivedAt === null &&
        thread.runtime?.providerInstanceId === instanceId &&
        thread.runtime.activeRunId !== null &&
        threadRuntimeIsActive(thread.runtime)
      ) {
        activeProjectIds.add(thread.projectId);
      }
    }
  }
  const availableProjects = currentProjects.filter((project) => project.archivedAt === null);
  const workspaceProject =
    currentProjects.find((project) => project.id === agent.defaultProjectId) ??
    availableProjects.find((project) => project.id === contextThread?.projectId) ??
    availableProjects.find((project) => project.id === workspaceContext?.projectId) ??
    (activeProjectIds.size === 1
      ? availableProjects.find((project) => activeProjectIds.has(project.id))
      : undefined) ??
    (availableProjects.length === 1 ? availableProjects[0] : undefined);
  const runtimeOptions =
    step === "runtime"
      ? [
          ...primaryRuntimeCandidates,
          ...allRuntimeCandidates.filter((candidate) => !candidate.ready && !candidate.inlineLogin),
        ]
      : [];
  const selectedRuntime = runtimeOptions.find(({ option }) => option.value === shown.selected);
  const selectedProvider = selectedRuntime?.provider;
  const selectedStatus = selectedRuntime?.status;
  const model = selectedRuntime?.model;
  const runtimeLabel = selectedProvider?.displayName ?? selectedProvider?.driver;
  const question: ComposerProductQuestion["question"] = {
    id: key,
    multiSelect: false,
    required: step === "runtime" || step === "workspace",
    header:
      step === "runtime"
        ? gt("Runtime", { $context: "agent setup step" })
        : step === "workspace"
          ? gt("Default project", { $context: "agent setup step" })
          : step === "name"
            ? gt("Name", { $context: "agent setup step" })
            : gt("Role", { $context: "agent setup step" }),
    question:
      step === "runtime"
        ? environment?.serverConfig === undefined ||
          (scanningRuntimes && primaryRuntimeCandidates.length === 0)
          ? gt("Detecting runtimes…")
          : primaryRuntimeCandidates.length === 0
            ? gt("No installed runtime detected.")
            : gt("Choose a runtime")
        : step === "workspace"
          ? gt("Choose a default project")
          : step === "name"
            ? gt("Give the Agent a name")
            : gt("What is this Agent mainly responsible for?"),
    options:
      step === "runtime"
        ? [
            ...runtimeOptions.map(({ option }) => option),
            { label: gt("Manage runtimes"), description: "", value: CONFIGURE_RUNTIME },
          ]
        : step === "workspace"
          ? buildClubSetupWorkspaceOptions({
              supportsNoProject,
              workspaceProject,
              currentProjects,
              hasFolderPicker: Boolean(pickFolder),
            })
          : step === "duty"
            ? dutyOptions.map(({ label, description, value }) => ({
                label: resolve(label),
                description: resolve(description),
                value,
              }))
            : [],
    allowCustomAnswer: step !== "runtime",
    ...(step === "name" ? { initialAnswer: agent.name } : {}),
  };
  const enableRuntime = async (provider: ServerProvider, setupMode?: "managed") => {
    const { instanceId, driver } = provider;
    const previous = settings.providerInstances[instanceId] ?? { driver };
    const config = previous.config;
    const instance: ProviderInstanceConfig = {
      ...previous,
      enabled: true,
      ...(setupMode || providerInstanceConfigEnabledFlag(config) === false
        ? {
            config: {
              ...(config as Record<string, unknown>),
              enabled: true,
              ...(setupMode ? { setupMode } : {}),
            },
          }
        : {}),
    };
    const result = await persistProvider({ operation: "upsert", instanceId, instance });
    if (result._tag === "Success") return true;
    if (isAtomCommandInterrupted(result)) return false;
    throw squashAtomCommandFailure(result);
  };
  const submit = (skip = false) => {
    const actionLabel = selectedStatus?.canEnable
      ? gt("Couldn’t enable {name}", { name: runtimeLabel })
      : gt("Failed to save Agent configuration");
    return runAction(actionLabel, async () => {
      let patch: Partial<ClubAgent>;
      let confirmedWorkspace: string | undefined;
      if (step === "runtime") {
        if (!selectedProvider && shown.selected !== CONFIGURE_RUNTIME) return;
        if (selectedProvider && selectedStatus?.canEnable) {
          await enableRuntime(selectedProvider);
          return;
        }
        if (selectedProvider && selectedRuntime?.inlineLogin) {
          setLogin({ key: loginKey, instanceId: selectedProvider.instanceId, checking: false });
          return;
        }
        if (
          selectedProvider?.driver === "acpRegistry" &&
          selectedProvider.enabled &&
          selectedProvider.installed &&
          selectedProvider.nativeSessions === undefined &&
          (selectedProvider.status === "ready" || selectedProvider.status === "warning") &&
          selectedProvider.auth.status !== "unauthenticated" &&
          canManageProviders
        ) {
          setLogin({ key: loginKey, instanceId: selectedProvider.instanceId, checking: true });
          const refreshed = await refreshProviders({
            environmentId,
            input: { instanceId: selectedProvider.instanceId },
          });
          if (refreshed._tag === "Failure") {
            setLogin(null);
            throw squashAtomCommandFailure(refreshed);
          }
          return;
        }
        if (!selectedProvider || !model) {
          await navigate({
            to: "/settings/providers",
            state: { clubAgentProviderSetup: true },
            search: {
              environmentId,
              ...(selectedProvider ? { instanceId: selectedProvider.instanceId } : {}),
            },
          });
          return;
        }
        patch = {
          modelSelection:
            agent.modelSelection?.instanceId === selectedProvider.instanceId &&
            agent.modelSelection.model === model
              ? agent.modelSelection
              : { instanceId: selectedProvider.instanceId, model },
          setupStep: "workspace",
        };
      } else if (step === "workspace") {
        let project = currentProjects.find((item) => item.id === shown.selected);
        let projectId: ProjectId | null | undefined = project?.id;
        let path = shown.text.trim();
        if (shown.selected === CLUB_AGENT_NO_PROJECT_VALUE && !path) {
          if (!supportsNoProject) {
            toastManager.add({
              type: "error",
              title: gt("This machine doesn’t support no-project mode"),
            });
            return;
          }
          confirmedWorkspace = CLUB_AGENT_NO_PROJECT_LABEL;
          patch = { defaultProjectId: null, setupStep: "name" };
        } else {
          if (shown.selected === "pick-directory") {
            if (!pickFolder) return;
            const selected = await pickFolder(workspaceProject?.workspaceRoot ?? "~").catch(
              () => null,
            );
            if (!selected) {
              setAnswer({ key, text: "", cursor: 0, selected: "", touched: true });
              return;
            }
            path = selected;
            setAnswer({ key, text: path, cursor: path.length, selected: "", touched: true });
          }
          if (path) {
            const resolved = resolveAddProjectPath({
              rawPath: path,
              currentProjectCwd:
                currentProjects.find((item) => item.id === agent.defaultProjectId)?.workspaceRoot ??
                null,
              platform,
            });
            if (!resolved.ok) {
              toastManager.add({ type: "error", title: resolved.error });
              return;
            }
            confirmedWorkspace = resolved.path;
            project =
              findExistingAddProject({ projects, environmentId, path: resolved.path }) ?? undefined;
            if (project && isScratchProject(project, scratchWorkspaceRoot)) {
              confirmedWorkspace = CLUB_AGENT_NO_PROJECT_LABEL;
              projectId = null;
            } else {
              projectId = project?.id;
              if (!project) {
                projectId = newProjectId();
                const command = buildProjectCreateCommand({
                  commandId: CommandId.make(randomUUID()),
                  projectId,
                  workspaceRoot: resolved.path,
                });
                const result = await createProject({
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
                if (result._tag !== "Success") return;
              }
            }
          }
          if (projectId === undefined) return;
          if (projectId !== null) {
            confirmedWorkspace = project?.workspaceRoot ?? confirmedWorkspace;
            if (project?.archivedAt != null) {
              const result = await updateProject({
                environmentId,
                input: { projectId, archived: false },
              });
              if (result._tag !== "Success") return;
            }
          }
          patch = { defaultProjectId: projectId, setupStep: "name" };
        }
      } else if (step === "name") {
        const name = skip ? agent.name : shown.text.trim();
        if (!name) return;
        patch = { name, setupStep: "duty" };
      } else
        patch = {
          description: skip ? "" : shown.text.trim() || shown.selected,
          setupStep: "done",
        };
      const releaseOpening =
        step === "duty"
          ? retainOpeningClubAgentDm(scopeThreadRef(environmentId, ThreadId.make(agentId)))
          : null;
      try {
        const result = await update({
          environmentId,
          input: { patch: { clubAgents: { [agentId]: { ...patch, expectedSetupStep: step } } } },
        });
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) return;
          throw squashAtomCommandFailure(result);
        }
        const saved = result.value.clubAgents[agentId];
        if (saved && saved.setupStep === patch.setupStep) {
          const optionIndex =
            shown.selected === "pick-directory"
              ? -1
              : question.options.findIndex(
                  (option) => (option.value ?? option.label) === shown.selected,
                );
          const text = skip
            ? step === "name"
              ? saved.name
              : gt("Skipped")
            : (confirmedWorkspace ??
              (shown.text.trim() || question.options[optionIndex]?.label || shown.selected));
          layout?.setSetupAnswers((current) => {
            const answerKey = `${environmentId}:${agentId}`;
            return {
              ...current,
              [answerKey]: [
                ...trimSetupAnswersBefore(current[answerKey] ?? [], agentId, stepIndex),
                {
                  id: key,
                  title: question.header,
                  question: question.question,
                  text,
                  ...(optionIndex >= 0 ? { optionIndex } : {}),
                },
              ],
            };
          });
        }
        if (
          saved &&
          saved.setupStep === "done" &&
          saved.modelSelection &&
          clubAgentHasWorkspace(saved, supportsNoProject)
        )
          await onConfigured?.(saved);
      } finally {
        releaseOpening?.();
      }
    });
  };
  const cancelSetup = () =>
    runAction(gt("Failed to delete Agent draft"), async () => {
      const confirmed = await requestConfirmDialog(
        gt("Delete Agent draft “{name}”?", { name: agent.name }),
        {
          variant: "destructive",
          labels: {
            cancel: gt("Continue setup", { $context: "agent draft" }),
            confirm: gt("Delete draft"),
          },
        },
      );
      if (!confirmed) return;

      const threadId = ThreadId.make(agentId);
      const thread = readThreadShell(scopeThreadRef(environmentId, threadId));
      if (
        thread?.club?.kind === "dm" &&
        thread.club.agentId === agentId &&
        thread.deletedAt === null
      ) {
        const result = await deleteThread({
          environmentId,
          input: { threadId, onlyIfUnused: true },
        });
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) return;
          throw squashAtomCommandFailure(result);
        }
      }
      const result = await update({
        environmentId,
        input: { patch: { clubAgents: { [agentId]: null } } },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }

      useComposerDraftStore.getState().clearDraftThread(clubAgentDraftId(environmentId, agentId));
      layout?.setSetupAnswers((current) => {
        const next = { ...current };
        delete next[`${environmentId}:${agentId}`];
        return next;
      });
      layout?.clearProfile();
      layout?.setTaskOpen(false);
      await navigate({ to: "/", replace: true });
    });
  const previous = () => {
    if (stepIndex <= minStepIndex) return;
    const previousStep = SETUP_STEPS[stepIndex - 1]!;
    return runAction(gt("Couldn’t go back to the previous question"), async () => {
      const result = await update({
        environmentId,
        input: {
          patch: {
            clubAgents: { [agentId]: { setupStep: previousStep, expectedSetupStep: step } },
          },
        },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }
      const saved = result.value.clubAgents[agentId];
      if (saved?.setupStep === previousStep) {
        if (previousStep === "workspace" && saved.defaultProjectId === null && supportsNoProject) {
          setAnswer({
            key: `${agentId}:workspace`,
            text: "",
            cursor: 0,
            selected: CLUB_AGENT_NO_PROJECT_VALUE,
            touched: true,
          });
        }
        layout?.setSetupAnswers((current) => {
          const answerKey = `${environmentId}:${agentId}`;
          return {
            ...current,
            [answerKey]: trimSetupAnswersBefore(current[answerKey] ?? [], agentId, stepIndex - 1),
          };
        });
      }
    });
  };
  const canSubmit =
    step === "name"
      ? shown.text.trim().length > 0
      : step === "runtime"
        ? Boolean(selectedRuntime || shown.selected === CONFIGURE_RUNTIME)
        : shown.text.trim().length > 0 || shown.selected.length > 0;
  const dismissLogin = () => setLogin(null);
  const signIn =
    signingIn && selectedProvider && selectedRuntime && step === "runtime" ? (
      <RuntimeSignIn
        key={loginKey + selectedProvider.instanceId}
        environmentId={environmentId}
        environmentLabel={environment?.label ?? ""}
        provider={selectedProvider}
        checking={login.checking}
        needsLogin={selectedRuntime.inlineLogin}
        ready={selectedRuntime.ready}
        busy={busy}
        mode={readCodexSetupMode(settings.providerInstances[selectedProvider.instanceId]?.config)}
        onManaged={() =>
          void runAction(gt("Failed to save Agent configuration"), async () => {
            await enableRuntime(selectedProvider, "managed");
          })
        }
        onClose={dismissLogin}
        onContinue={() => {
          dismissLogin();
          void submit();
        }}
      />
    ) : null;
  return {
    signIn,
    question,
    questionIndex: stepIndex,
    questionCount: SETUP_STEPS.length,
    answers: {
      [key]: {
        selectedOptionValues: shown.selected ? [shown.selected] : [],
        customAnswer: shown.text,
      },
    },
    text: shown.text,
    cursor: shown.cursor,
    busy,
    canSubmit,
    onCancelSetup: canCancel ? () => void cancelSetup() : null,
    ...(step === "runtime"
      ? {
          ...(canManageProviders
            ? {
                questionAction: (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    className="shrink-0"
                    disabled={busy || scanningRuntimes}
                    aria-busy={scanningRuntimes}
                    onClick={() => void scanRuntimes()}
                  >
                    <RefreshIcon refreshing={scanningRuntimes} />
                    <span>{scanningRuntimes ? gt("Scanning…") : gt("Rescan")}</span>
                  </Button>
                ),
              }
            : {}),
          otherOptions: {
            label: gt("Other runtimes"),
            startIndex: primaryRuntimeCandidates.length,
          },
        }
      : {}),
    onTextChange: (text, cursor) => setAnswer({ key, text, cursor, selected: "", touched: true }),
    onSelect: (_questionId, selected) =>
      setAnswer({ key, text: "", cursor: 0, selected, touched: true }),
    onSubmit: () => void submit(),
    onPrevious: stepIndex > minStepIndex ? () => void previous() : undefined,
    onDismiss: () => void submit(true),
  };
}

function RuntimeSignIn({
  environmentId,
  environmentLabel,
  provider,
  checking,
  needsLogin,
  ready,
  busy,
  mode,
  onManaged,
  onClose,
  onContinue,
}: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  provider: ServerProvider;
  checking: boolean;
  needsLogin: boolean;
  ready: boolean;
  busy: boolean;
  mode: "managed" | "existing";
  onManaged: () => void;
  onClose: () => void;
  onContinue: () => void;
}) {
  const gt = useGT();
  const [pendingProbe, setPendingProbe] = useState(checking);
  if (
    pendingProbe &&
    !busy &&
    (needsLogin ||
      provider.status !== "ready" ||
      !provider.installed ||
      provider.auth.status === "unauthenticated")
  )
    setPendingProbe(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bound the wait if a disconnected subscription loses the probe result
  useEffect(() => {
    if (!pendingProbe) return;
    const timer = window.setTimeout(() => setPendingProbe(false), 65000);
    return () => window.clearTimeout(timer);
  }, [pendingProbe]);
  // An installed ACP binary initially has a provisional model. Do not treat
  // this snapshot (including after a reconnect) as proof of authentication.
  const advance =
    !busy &&
    (checking && !needsLogin
      ? provider.status === "ready" &&
        provider.nativeSessions !== undefined &&
        provider.auth.status !== "unauthenticated"
      : ready &&
        provider.auth.status === "authenticated" &&
        (provider.driver !== "acpRegistry" || provider.nativeSessions !== undefined));
  const resume = useEffectEvent(onContinue);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- continue the draft after the server resolves the selected runtime
  useEffect(() => {
    if (advance) resume();
  }, [advance]);
  const target = { environmentId, instanceId: provider.instanceId, provider };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {pendingProbe
              ? gt("Checking...")
              : gt("Sign in to {name}", { name: provider.displayName ?? provider.driver })}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {pendingProbe ? null : checking && !needsLogin && !provider.nativeSessions ? (
            <div className="flex items-center justify-between gap-3 text-sm">
              <span>{provider.message ?? gt("Could not check this provider.")}</span>
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  setPendingProbe(true);
                  onContinue();
                }}
              >
                {gt("Retry")}
              </Button>
            </div>
          ) : provider.driver === "codex" ? (
            <CodexSetupSection
              {...target}
              enabled={provider.enabled}
              presentation="onboarding"
              autoStart
              mode={mode}
              onSignInCancelled={onClose}
              onModeChange={(next) => (next === "existing" ? onClose() : onManaged())}
            />
          ) : (
            <ProviderAuthenticationSection
              {...target}
              environmentLabel={environmentLabel}
              readOnly={false}
              onboarding
            />
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

export function ClubAgentSetupCancel({ question }: { question: ClubAgentQuestion }) {
  return (
    <>
      {question.signIn}
      {question.onCancelSetup ? (
        <Button
          type="button"
          variant="secondary-destructive"
          size="sm-pill"
          data-club-setup-cancel=""
          className="absolute right-(--club-composer-inline-inset) top-3 z-10"
          disabled={question.busy}
          onClick={question.onCancelSetup}
        >
          <Trash2Icon aria-hidden="true" className="size-3.5" />
          <T>Delete draft</T>
        </Button>
      ) : null}
    </>
  );
}

export function ClubAgentSetupChat({
  environmentId,
  agentId,
}: {
  environmentId: EnvironmentId;
  agentId: string;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const agent = settings.clubAgents[agentId];
  const layout = useClubWorkspaceLayout();
  const openAgentDm = useOpenClubAgentDm();
  const [opening, setOpening] = useState(false);
  const draftId = clubAgentDraftId(environmentId, agentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 未建线程的 Agent 复用聊天外壳，清除上个 DM 的右栏上下文。
  useEffect(() => {
    layout?.clearProfile();
    layout?.clearSelectedTask();
    layout?.setTaskSourceRef(null);
    layout?.setTaskOpen(false);
  }, [layout]);
  const openDm = async (next: ClubAgent) => {
    setOpening(true);
    await openAgentDm(environmentId, agentId, next).finally(() => {
      setOpening(false);
    });
  };
  const question = useClubAgentQuestion(environmentId, agentId, openDm);
  if (!agent || !question) return null;
  return (
    <ChatConversationSurface>
      <ChatConversationColumn>
        <ChatConversationHeader titleOnly>
          <ChatHeader
            activeThreadEnvironmentId={environmentId}
            activeThreadId={ThreadId.make(agentId)}
            activeThreadTitle={agent.name}
            isServerThread={false}
            activeProject={null}
            titleOnly
          />
        </ChatConversationHeader>
        <ChatConversationBody>
          <ClubAgentSetupCancel question={question} />
          <div className="w-full overflow-y-auto px-(--club-composer-inline-inset) pt-13 pb-80">
            <ClubAgentSetupAnswers environmentId={environmentId} agentId={agentId} />
          </div>
          <ChatComposerOverlay>
            <ChatComposerFrame fullWidth>
              <ClubAgentSetupComposer
                question={question}
                draftId={draftId}
                settings={settings}
                opening={opening}
                title={agent.name}
              />
            </ChatComposerFrame>
          </ChatComposerOverlay>
        </ChatConversationBody>
      </ChatConversationColumn>
    </ChatConversationSurface>
  );
}

export function ClubAgentInboxRows({
  providers,
  empty = null,
}: {
  providers: ReadonlyMap<string, ReadonlyMap<string, ComponentProps<typeof ClubRuntimeIcon>>>;
  /** 没有待配置 Agent 时渲染，供消息列表放置空态。 */
  empty?: ReactNode;
}) {
  const layout = useClubWorkspaceLayout();
  const configs = useServerConfigs();
  const threads = useQuietThreadShells();
  const navigate = useNavigate();
  const rows = [...configs].flatMap(([environmentId, config]) =>
    Object.entries(config.settings.clubAgents).flatMap(([agentId, agent]) => {
      if (
        !agent.setupStep ||
        agent.setupStep === "done" ||
        threads.some(
          (thread) =>
            thread.environmentId === environmentId &&
            thread.club?.kind === "dm" &&
            thread.club.agentId === agentId,
        )
      )
        return [];
      const provider = agent.modelSelection
        ? providers.get(environmentId)?.get(agent.modelSelection.instanceId)
        : undefined;
      return (
        <li
          key={`${environmentId}:${agentId}`}
          className="club-thread-row club-inbox-row relative list-none"
        >
          <button
            type="button"
            data-sidebar-row={`agent:${agentId}`}
            className="w-full text-left"
            onClick={() => {
              layout?.closeGroup();
              layout?.setNavigationMode("messages");
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId, threadId: ThreadId.make(agentId) },
              });
            }}
          >
            <ClubInboxRowContent
              avatar={
                <ClubAvatar
                  avatarId={agentId}
                  name={agent.name}
                  avatarUrl={agent.avatarUrl}
                  size={40}
                />
              }
              title={agent.name}
              titleMeta={provider ? <ClubRuntimeIcon {...provider} /> : null}
              preview={<T context="agent draft">Continue setup</T>}
            />
          </button>
        </li>
      );
    }),
  );
  if (rows.length === 0) return empty;
  return <ul role="presentation">{rows}</ul>;
}

export function usePendingClubAgentAtRoute() {
  const { shownTarget } = useShownThreadRouteTarget();
  const ref = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const shell = useQuietThreadShell(ref);
  const configs = useServerConfigs();
  return Boolean(
    ref && !shell && configs.get(ref.environmentId)?.settings.clubAgents[ref.threadId]?.setupStep,
  );
}

function ClubAgentSetupComposer({
  question,
  draftId,
  settings,
  opening = false,
  title,
}: {
  question: ComposerProductQuestion;
  draftId: DraftId;
  settings: Pick<
    import("@t3tools/contracts/settings").UnifiedSettings,
    "composerRichTextEnabled" | "sendShortcut"
  >;
  opening?: boolean;
  title: string;
}) {
  const gt = useGT();
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const isCompact = useMediaQuery("max-sm");
  const blocked = opening || question.busy;
  const isChoiceOnly = question.question.allowCustomAnswer === false;
  const questionCard = <ComposerProductQuestionCard product={question} busy={blocked} />;
  return (
    <ComposerForm
      className="max-w-none"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked && question.canSubmit) question.onSubmit();
      }}
    >
      <ComposerQuestionDock question={questionCard} />
      <ComposerInputFrame>
        <ComposerBody>
          <ComposerPromptEditorTiptap
            draftKey={draftId}
            ariaLabel={gt("Message {title}", { title })}
            value={question.text}
            cursor={question.cursor}
            literalText
            richTextEnabled={settings.composerRichTextEnabled}
            contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
            skills={[]}
            disabled={blocked || isChoiceOnly}
            placeholder={
              isChoiceOnly
                ? gt("Choose one above")
                : question.question.options.length === 0
                  ? gt("Type an answer")
                  : gt("Type an answer, or leave blank to use the selected option")
            }
            onChange={(text, cursor) => question.onTextChange(text, cursor)}
            onCommandKeyDown={(_key, event) => {
              const intent = composerSubmissionIntentForKey({
                event,
                keybindings,
                context: {},
                isSoftwareKeyboardOpen: false,
                isDraftThread: false,
                isRunning: false,
                sendShortcut: settings.sendShortcut,
                prompt: question.text,
              });
              if (!intent) return false;
              event.preventDefault();
              if (!blocked && question.canSubmit) question.onSubmit();
              return true;
            }}
            onPaste={() => {}}
            editorRef={editorRef}
          />
        </ComposerBody>
        <ComposerFooter compact={isCompact} className="pt-2">
          <ComposerPrimaryActions
            compact={isCompact}
            canOperateThread
            pendingAction={productQuestionPrimaryAction(question, blocked)}
            isRunning={false}
            canInterrupt={false}
            isSendBusy={blocked}
            sendDisabledReason={null}
            isEnvironmentUnavailable={false}
            isPreparingWorktree={false}
            hasSendableContent={false}
            onPreviousPendingQuestion={question.onPrevious ?? (() => {})}
            onInterrupt={() => {}}
          />
        </ComposerFooter>
      </ComposerInputFrame>
    </ComposerForm>
  );
}

export function ClubAgentSetupAnswers({
  environmentId,
  agentId,
}: {
  environmentId: EnvironmentId;
  agentId: string;
}) {
  const layout = useClubWorkspaceLayout();
  const answers = layout?.setupAnswers[`${environmentId}:${agentId}`] ?? [];
  return (
    <div className="space-y-4">
      {answers.map((answer) => (
        <ClubConfirmationCard key={answer.id} answers={[answer]} />
      ))}
    </div>
  );
}
