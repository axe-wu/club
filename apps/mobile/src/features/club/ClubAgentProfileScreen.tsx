import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { ClubForwardSkillPayload } from "@t3tools/client-runtime/club-forward";
import {
  clubSkillPreferenceKey,
  isClubSkillNew,
  isClubSkillStarred,
  partitionClubSkills,
} from "@t3tools/client-runtime/club-skills";
import { formatClubTaskCode } from "@t3tools/client-runtime/club-task-code";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildProjectCreateCommand,
  findExistingAddProject,
  resolveAddProjectPath,
} from "@t3tools/client-runtime/operations/projects";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ClubAgent,
  type ClubMemory,
  type ModelSelection,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Sheet } from "../../components/ui/Sheet";
import { useOutreachTaskTitle } from "./useOutreachProfile";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useNowMinuteMs } from "../../lib/clock";
import { buildModelOptions } from "../../lib/modelOptions";
import { uuidv4 } from "../../lib/uuid";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import {
  clubRequestsEnvironment,
  notifyAgentMemoryChanged,
  useAgentMemoryRevision,
} from "../../state/clubRequests";
import { clubSkillsEnvironment, unwrapClubSkillCommandResult } from "../../state/clubSkills";
import { ClubForwardModal } from "./ClubForwardModal";
import { executeMobileClubForward } from "./clubForwardExecutor";
import { useProjects } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  environmentThreadShells,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { formatClubDisplayTime } from "../threads/messageTimestamp";
import { waitForThreadShell } from "../threads/threadForkNavigation";

import { ClubAvatar } from "./ClubAvatarView";
import {
  CLUB_AGENT_NO_PROJECT_MESSAGE,
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
  findClubAgentProject,
  isClubAgentNoProject,
} from "./clubAgentWorkspace";
import { CLUB_AVATAR_PACKS, clubAvatarPackUrls } from "./clubMode";
import { ClubProjectDirectoryModal, rankClubProjectDirectories } from "./ClubProjectDirectoryModal";
import { resolveClubTaskHeaderCode } from "./clubTaskHeaderCode";
import {
  clubTaskDisplayStatus,
  clubTaskParticipantKey,
  collectClubTaskParticipantsMap,
  isTopLevelClubTask,
} from "./clubTaskPresentation";
import {
  searchClubHubAgents,
  setClubHubAgentCollaboration,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubClient";
import { clubMobileRadius, useClubMobilePalette } from "./clubTheme";
import { useClubBackToList } from "./useClubBackToList";

const PROFILE_TABS = [
  { id: "work", label: msg("Work log") },
  { id: "capabilities", label: msg("Capabilities") },
  { id: "files", label: msg("Files") },
  { id: "profile", label: msg("Profile") },
] as const;

type ProfileTab = (typeof PROFILE_TABS)[number]["id"];

// 工作记录与文件含主人的私聊内容，只对 Agent 主人开放；非主人只看档案与能力。
const OWNER_ONLY_TABS: ReadonlySet<ProfileTab> = new Set(["work", "files"]);

export type ClubAgentProfileRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly agentId: string;
  readonly threadId?: string;
}>;

function currentSkillTimestampMs(): number {
  return Date.now();
}

function currentSkillTimestampIso(): string {
  return new Date().toISOString();
}

function WorkRecordTitle({ task }: { task: EnvironmentThreadShell }) {
  return useOutreachTaskTitle(task);
}

export function ClubAgentProfileScreen(props: ClubAgentProfileRouteProps) {
  const backToList = useClubBackToList();
  const resolveNoProjectText = useMessages();
  const resolveMessage = useMessages();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const agentId = props.route.params.agentId;
  const threadId = ThreadId.make(props.route.params.threadId ?? agentId);

  const navigation = useNavigation();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const nowMs = useNowMinuteMs();
  const gt = useGT();
  const messages = useMessages();

  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const projects = useProjects();
  const { environments } = useWorkspaceState();
  const settingsWritable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const operateWritable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const getAgentMemory = useAtomCommand(clubRequestsEnvironment.getAgentMemory, {
    reportFailure: false,
  });
  const putAgentMemory = useAtomCommand(clubRequestsEnvironment.putAgentMemory, {
    reportFailure: false,
  });
  const packageSkill = useAtomCommand(clubSkillsEnvironment.packageSkill);
  const deliverSkillToAgent = useAtomCommand(clubSkillsEnvironment.deliverSkillToAgent);
  const hubState = useClubHubState();
  const [skillNowMs] = useState(() => Date.now());
  const [forwardSkillPayload, setForwardSkillPayload] = useState<ClubForwardSkillPayload | null>(
    null,
  );
  const selectDetail = useSelectWorkspaceDetail();
  const [openingDm, setOpeningDm] = useState(false);

  const agent = config?.settings.clubAgents[agentId];
  const connected = environments.some(
    (environment) =>
      environment.environmentId === environmentId && environment.connectionState === "connected",
  );
  const existingDmThread = useMemo(
    () =>
      threads.find(
        (thread) =>
          thread.environmentId === environmentId &&
          !thread.deletedAt &&
          thread.club?.kind === "dm" &&
          thread.club.agentId === agentId,
      ) ?? null,
    [threads, environmentId, agentId],
  );
  const editable = settingsWritable.has(environmentId);
  const canEditMemory = useAtomValue(
    clubRequestsEnvironment.putAgentMemory.permissionAtom(environmentId),
  );
  const scratchWorkspaceRoot = config?.scratchWorkspaceRoot ?? null;
  const supportsNoProject = scratchWorkspaceRoot !== null;

  const envProjects = useMemo(
    () =>
      rankClubProjectDirectories(
        filterSelectableClubProjects(projects, environmentId, scratchWorkspaceRoot).filter(
          (project) => !project.archivedAt,
        ),
        { excludeNested: true },
      ),
    [projects, environmentId, scratchWorkspaceRoot],
  );
  const rawDefaultProject = useMemo(
    () =>
      projects.find(
        (project) =>
          project.environmentId === environmentId && project.id === agent?.defaultProjectId,
      ) ?? null,
    [projects, environmentId, agent?.defaultProjectId],
  );
  const defaultProject = useMemo(
    () =>
      findClubAgentProject(projects, environmentId, agent?.defaultProjectId, scratchWorkspaceRoot),
    [projects, environmentId, agent?.defaultProjectId, scratchWorkspaceRoot],
  );
  const isNoProject = agent
    ? isClubAgentNoProject(agent, rawDefaultProject, scratchWorkspaceRoot)
    : false;
  const providers = config?.providers ?? [];
  const activeProvider = useMemo(
    () => providers.find((item) => item.instanceId === agent?.modelSelection?.instanceId) ?? null,
    [providers, agent?.modelSelection?.instanceId],
  );

  const [selectedTab, setTab] = useState<ProfileTab>("work");
  const visibleTabs = PROFILE_TABS.filter((item) => editable || !OWNER_ONLY_TABS.has(item.id));
  const tab = visibleTabs.some((item) => item.id === selectedTab) ? selectedTab : "profile";
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState(false);
  const [saving, setSaving] = useState(false);

  const hubRooms = useClubHubRooms();
  const hubRoomsById = useMemo(() => new Map(hubRooms.map((room) => [room.id, room])), [hubRooms]);
  const participantsByKey = useMemo(() => collectClubTaskParticipantsMap(threads), [threads]);
  const agentTasks = useMemo(
    () =>
      threads
        .filter(
          (thread) =>
            thread.environmentId === environmentId &&
            isTopLevelClubTask(thread) &&
            thread.club?.agentId === agentId,
        )
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
    [threads, environmentId, agentId],
  );

  const skills = useMemo(() => {
    if (!activeProvider) return [];
    return (
      resolveProviderSkillsForCwd(activeProvider, defaultProject?.workspaceRoot ?? null) ?? []
    ).filter((item) => item.enabled);
  }, [activeProvider, defaultProject?.workspaceRoot]);
  const [refreshingSkills, setRefreshingSkills] = useState(false);
  const [showSystemSkills, setShowSystemSkills] = useState(false);
  const skillPreferences = config?.settings.clubSkillPreferences;
  const {
    starred: starredSkills,
    regular: userSkills,
    system: systemSkills,
  } = useMemo(() => partitionClubSkills(skills, skillPreferences), [skills, skillPreferences]);

  const markSkillSeen = (skill: ServerProviderSkill) => {
    if (!editable || !isClubSkillNew(skill, skillPreferences, currentSkillTimestampMs())) return;
    const key = clubSkillPreferenceKey(skill);
    void updateSettings({
      environmentId,
      input: {
        patch: {
          clubSkillPreferences: {
            [key]: { seenAt: currentSkillTimestampIso() },
          },
        },
      },
    }).catch(() => undefined);
  };

  const toggleSkillStar = (skill: ServerProviderSkill) => {
    if (!editable) return;
    const key = clubSkillPreferenceKey(skill);
    const nextStarred = !isClubSkillStarred(skill, skillPreferences);
    void updateSettings({
      environmentId,
      input: {
        patch: {
          clubSkillPreferences: {
            [key]: { starred: nextStarred },
          },
        },
      },
    }).catch(() => undefined);
  };

  const openForwardSkill = (skill: ServerProviderSkill) => {
    if (!editable) return;
    markSkillSeen(skill);
    setForwardSkillPayload({
      kind: "skill",
      environmentId,
      skillName: skill.name,
      ...(skill.displayName ? { displayName: skill.displayName } : {}),
      ...(skill.description ? { description: skill.description } : {}),
      skillPath: skill.path,
      ...(skill.scope ? { scope: skill.scope } : {}),
      ...(agent?.name ? { sourceAgentName: agent.name } : {}),
    });
  };

  const renderMobileSkillCard = (skill: ServerProviderSkill, keyPrefix: string) => {
    const title = skill.displayName ?? skill.name;
    const isStarred = isClubSkillStarred(skill, skillPreferences);
    const isNew = isClubSkillNew(skill, skillPreferences, skillNowMs);
    const ownerSkillActions = editable
      ? [
          {
            text: isStarred ? gt("Remove from Starred") : gt("Add to Starred"),
            onPress: () => toggleSkillStar(skill),
          },
          {
            text: gt("Forward"),
            onPress: () => openForwardSkill(skill),
          },
        ]
      : [];
    return (
      <Pressable
        key={`${keyPrefix}:${skill.scope ?? "user"}:${skill.path ?? skill.name}`}
        accessibilityRole="button"
        onPress={() => {
          markSkillSeen(skill);
          Dialog.alert(
            title,
            skill.description ?? skill.name,
            ownerSkillActions.length > 0
              ? [{ text: gt("Cancel"), style: "cancel" }, ...ownerSkillActions]
              : undefined,
          );
        }}
        onLongPress={
          ownerSkillActions.length > 0
            ? () => {
                Dialog.alert(title, skill.description ?? undefined, [
                  { text: gt("Cancel"), style: "cancel" },
                  ...ownerSkillActions,
                ]);
              }
            : undefined
        }
        style={({ pressed }) => [
          styles.skillCard,
          {
            backgroundColor: pressed ? palette.surfaceOverlay : palette.surfaceRaised,
          },
        ]}
      >
        <View style={styles.skillTitleRow}>
          <Text numberOfLines={1} style={[styles.skillTitle, { color: palette.ink }]}>
            {title}
          </Text>
          {isNew ? <Text style={[styles.skillNewText, { color: palette.unread }]}>NEW</Text> : null}
          {isStarred ? <SymbolView name="star.fill" size={11} tintColor="#f59e0b" /> : null}
        </View>
        {skill.description ? (
          <Text numberOfLines={2} style={[styles.skillDesc, { color: palette.muted }]}>
            {skill.description}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const canReadMemory = useAtomValue(
    clubRequestsEnvironment.getAgentMemory.permissionAtom(environmentId),
  );
  const agentMemoryRevision = useAgentMemoryRevision(environmentId, agentId);
  const memoryFetchKey = canReadMemory ? `${environmentId}:${agentId}:${agentMemoryRevision}` : "";
  const [memoryState, setMemoryState] = useState<{
    readonly key: string;
    readonly memory: ClubMemory | null;
    readonly error: string | null;
  }>({ key: "", memory: null, error: null });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads agent memory when entering profile or after agent memory changes
  useEffect(() => {
    if (!memoryFetchKey) return;
    let active = true;
    void getAgentMemory({
      environmentId,
      input: { agentId },
    }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") {
        setMemoryState({ key: memoryFetchKey, memory: result.value.memory, error: null });
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setMemoryState((prev) => ({
          key: memoryFetchKey,
          memory: prev.memory,
          error: failure instanceof Error ? failure.message : String(failure),
        }));
      }
    });
    return () => {
      active = false;
    };
  }, [agentId, environmentId, getAgentMemory, memoryFetchKey]);

  const currentAgentMemory = memoryState.memory;
  const memoryError = memoryState.error;
  const [editingMemory, setEditingMemory] = useState(false);
  const [editingMemoryVersion, setEditingMemoryVersion] = useState(0);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);
  const memoryReadyToEdit =
    canEditMemory && !editingMemory && currentAgentMemory !== null && !memoryError;

  const threadState = useEnvironmentThread(environmentId, threadId);
  const projection = Option.getOrUndefined(threadState.data);
  const sharedFiles = useMemo(
    () =>
      [...(projection?.messages ?? [])].reverse().flatMap((message) =>
        message.attachments.map((attachment) => ({
          key: `${message.id}:${attachment.id}`,
          createdAt: DateTime.formatIso(message.createdAt),
          attachment,
        })),
      ),
    [projection?.messages],
  );

  const [draftName, setDraftName] = useState("");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftNoProject, setDraftNoProject] = useState(false);
  const [draftProjectPath, setDraftProjectPath] = useState("");
  const [draftSelection, setDraftSelection] = useState<ModelSelection | null>(null);
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const [showAllSkills, setShowAllSkills] = useState(false);

  const startEditProfile = () => {
    if (!agent) return;
    setDraftName(agent.name);
    setDraftDescription(agent.description);
    setDraftNoProject(isNoProject);
    setDraftProjectPath(defaultProject?.workspaceRoot ?? "");
    setDraftSelection(agent.modelSelection);
    setTab("profile");
    setEditingProfile(true);
  };

  const saveAgentPatch = async (patch: Partial<ClubAgent>) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { clubAgents: { [agentId]: patch } } },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      Dialog.alert(gt("Save failed"), gt("Couldn't update the agent profile. Try again later."));
      return false;
    }
    return true;
  };

  const handleSaveProfile = async () => {
    const trimmed = draftName.trim();
    if (!trimmed) {
      Dialog.alert(gt("Enter a name"), gt("Agent name can't be empty."));
      return;
    }
    let nextProjectId: ProjectId | null = agent?.defaultProjectId ?? null;
    const trimmedPath = draftProjectPath.trim();
    if (draftNoProject) {
      nextProjectId = null;
    } else if (trimmedPath !== (defaultProject?.workspaceRoot ?? "") || isNoProject) {
      if (!trimmedPath) {
        Dialog.alert(
          gt("Invalid working directory"),
          gt("Choose no project, or enter a default project."),
        );
        return;
      }
      const resolved = resolveAddProjectPath({
        rawPath: trimmedPath,
        currentProjectCwd: defaultProject?.workspaceRoot ?? null,
        platform: config?.environment.platform.os === "windows" ? "Windows" : "macOS",
      });
      if (!resolved.ok) {
        Dialog.alert(gt("Invalid working directory"), resolved.error);
        return;
      }
      const existing = findExistingAddProject({
        projects,
        environmentId,
        path: resolved.path,
      });
      if (existing && isScratchProject(existing, scratchWorkspaceRoot)) {
        nextProjectId = null;
      } else if (existing) {
        nextProjectId = existing.id;
        if (existing.archivedAt != null) {
          setSaving(true);
          const restored = await updateProject({
            environmentId,
            input: { projectId: existing.id, archived: false },
          });
          setSaving(false);
          if (restored._tag === "Failure") {
            if (!isAtomCommandInterrupted(restored)) {
              const err = squashAtomCommandFailure(restored);
              Dialog.alert(
                gt("Couldn't restore project"),
                err instanceof Error ? err.message : gt("Couldn't restore this project directory."),
              );
            }
            return;
          }
        }
      } else {
        const newId = ProjectId.make(uuidv4());
        const command = buildProjectCreateCommand({
          commandId: CommandId.make(uuidv4()),
          projectId: newId,
          workspaceRoot: resolved.path,
        });
        setSaving(true);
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
        setSaving(false);
        if (created._tag === "Failure") {
          if (!isAtomCommandInterrupted(created)) {
            const err = squashAtomCommandFailure(created);
            Dialog.alert(
              gt("Couldn't create working directory"),
              err instanceof Error
                ? err.message
                : gt("Make sure the directory path is accessible, then try again."),
            );
          }
          return;
        }
        nextProjectId = newId;
      }
    }
    const ok = await saveAgentPatch({
      name: trimmed,
      description: draftDescription.trim(),
      defaultProjectId: nextProjectId,
      modelSelection: draftSelection,
    });
    if (ok) setEditingProfile(false);
  };

  const handleDeleteAgent = () => {
    if (!agent) return;
    Dialog.confirm({
      title: gt('Delete agent "{name}"?', { name: agent.name }),
      message: gt("It will no longer appear in Contacts. Chat history stays viewable."),
      confirmText: gt("Delete agent"),
      cancelText: gt("Cancel"),
      destructive: true,
      onConfirm: () => {
        void (async () => {
          const result = await updateSettings({
            environmentId,
            input: { patch: { clubAgents: { [agentId]: null } } },
          });
          if (result._tag === "Success") {
            navigation.dispatch(StackActions.popToTop());
          } else {
            Dialog.alert(gt("Delete failed"), gt("Couldn't delete this agent. Try again later."));
          }
        })();
      },
    });
  };

  const handleSaveMemory = async () => {
    if (savingMemory) return;
    setSavingMemory(true);
    const result = await putAgentMemory({
      environmentId,
      input: {
        agentId,
        content: memoryDraft,
        expectedVersion: editingMemoryVersion,
      },
    }).finally(() => setSavingMemory(false));
    if (result._tag === "Success") {
      setMemoryState({ key: memoryFetchKey, memory: result.value.memory, error: null });
      setEditingMemory(false);
    } else {
      notifyAgentMemoryChanged(environmentId, agentId);
      Dialog.alert(
        gt("Save failed"),
        gt(
          "Couldn't save agent memory. It may have been updated elsewhere; refresh and try again.",
        ),
      );
    }
  };

  const handleRefreshSkills = async () => {
    if (refreshingSkills) return;
    setRefreshingSkills(true);
    await refreshProviders({ environmentId, input: {} }).finally(() => setRefreshingSkills(false));
  };

  const handleStartDm = async () => {
    if (!agent || openingDm) return;
    if (agent.setupStep && agent.setupStep !== "done") {
      navigation.dispatch(StackActions.push("ClubAgentSetup", { environmentId, agentId }));
      return;
    }
    if (existingDmThread) {
      selectDetail({
        name: "Thread",
        params: { environmentId: existingDmThread.environmentId, threadId: existingDmThread.id },
      });
      return;
    }
    if (!connected) {
      Dialog.alert(
        gt("Machine not connected"),
        gt("Connect this machine before starting a direct chat."),
      );
      return;
    }
    if (!operateWritable.has(environmentId)) {
      Dialog.alert(gt("No permission"), gt("This connection is read-only."));
      return;
    }
    if (!agent.modelSelection || !clubAgentHasWorkspace(agent, supportsNoProject)) {
      if (agent.defaultProjectId === null && !supportsNoProject && agent.modelSelection) {
        Dialog.alert(
          gt("No-project chats not supported"),
          gt("This machine doesn't support chats without a project. Set a default project first."),
        );
        return;
      }
      navigation.dispatch(StackActions.push("ClubAgentSetup", { environmentId, agentId }));
      return;
    }
    setOpeningDm(true);
    let projectId = agent.defaultProjectId;
    if (projectId === null) {
      const scratch = await openScratch({ environmentId, input: {} });
      if (scratch._tag === "Failure") {
        setOpeningDm(false);
        if (!isAtomCommandInterrupted(scratch)) {
          const error = squashAtomCommandFailure(scratch);
          Dialog.alert(
            gt("Couldn't open direct chat"),
            error instanceof Error
              ? error.message
              : gt("Couldn't prepare a workspace for the no-project chat."),
          );
        }
        return;
      }
      projectId = scratch.value.id;
    }
    const targetThreadId = ThreadId.make(agentId);
    const ref = scopeThreadRef(environmentId, targetThreadId);
    const result = await createThread({
      environmentId,
      input: {
        threadId: targetThreadId,
        projectId,
        title: agent.name,
        modelSelection: agent.modelSelection,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        club: { kind: "dm", agentId },
      },
    });
    if (result._tag === "Failure") {
      setOpeningDm(false);
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt("Couldn't open direct chat"),
          error instanceof Error ? error.message : gt("Failed to create the agent direct chat."),
        );
      }
      return;
    }
    const ready = await waitForThreadShell(ref);
    setOpeningDm(false);
    if (ready) {
      selectDetail({
        name: "Thread",
        params: { environmentId, threadId: targetThreadId },
      });
    } else {
      Dialog.alert(
        gt("Direct chat sync timed out"),
        gt("The direct chat was created but hasn't finished syncing. Try again later."),
      );
    }
  };

  if (!agent) {
    return (
      <View style={[styles.screen, { backgroundColor: palette.canvas }]}>
        <AppBar
          title={gt("Agent profile")}
          surfaceColor={palette.canvas}
          onBackToList={backToList}
          hideBottomBorder
        />
        <View style={styles.emptyState}>
          <Text style={[styles.emptyTitle, { color: palette.ink }]}>{gt("Agent not found")}</Text>
          <Text style={[styles.emptySubtitle, { color: palette.muted }]}>
            {gt("Chat history is still viewable.")}
          </Text>
        </View>
      </View>
    );
  }

  return (
    // 编辑档案/长期记忆时输入框随键盘上移，与 Agent 配置页一致。
    <KeyboardAvoidingView
      automaticOffset
      behavior="padding"
      style={[styles.screen, { backgroundColor: palette.canvas }]}
    >
      <AppBar
        title={gt("Agent profile")}
        surfaceColor={palette.canvas}
        onBackToList={backToList}
        menus={
          editable
            ? [
                {
                  title: gt("More"),
                  icon: "ellipsis",
                  items: [
                    {
                      id: "edit-profile",
                      title: gt("Edit profile"),
                      icon: "pencil",
                      onPress: startEditProfile,
                    },
                    {
                      id: "change-avatar",
                      title: gt("Change avatar"),
                      icon: "person.crop.circle",
                      onPress: () => setAvatarOpen(true),
                    },
                    {
                      id: "delete-agent",
                      title: gt("Delete agent"),
                      icon: "trash",
                      destructive: true,
                      onPress: handleDeleteAgent,
                    },
                  ],
                },
              ]
            : undefined
        }
        hideBottomBorder
      />

      <NativeScrollView
        style={{ backgroundColor: palette.canvas }}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: Math.max(insets.bottom, 20) + 24 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.headerBlock}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Change avatar")}
            disabled={!editable}
            onPress={() => setAvatarOpen(true)}
            style={styles.avatarButton}
          >
            <ClubAvatar
              environmentId={environmentId}
              avatarId={agentId}
              avatarUrl={agent.avatarUrl}
              name={agent.name}
              size={80}
              fontSize={30}
            />
            {editable ? (
              <View
                style={[
                  styles.avatarEditBadge,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                <SymbolView name="camera" size={12} tintColor={palette.ink} />
              </View>
            ) : null}
          </Pressable>
          <Text style={[styles.agentName, { color: palette.ink }]}>{agent.name}</Text>
          <View style={styles.runtimeRow}>
            {activeProvider ? <ProviderIcon provider={activeProvider.driver} size={14} /> : null}
            <Text style={[styles.runtimeLabel, { color: palette.muted }]}>
              {activeProvider?.displayName ?? activeProvider?.driver ?? gt("No runtime selected")}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Message")}
            disabled={openingDm}
            onPress={() => void handleStartDm()}
            style={({ pressed }) => [
              styles.startChatButton,
              {
                backgroundColor: palette.ink,
                opacity: openingDm ? 0.55 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <SymbolView name="bubble.left" size={14} tintColor={palette.canvas} />
            <Text style={[styles.startChatButtonLabel, { color: palette.canvas }]}>
              {openingDm ? gt("Opening…") : gt("Message")}
            </Text>
          </Pressable>
        </View>

        <View style={[styles.tabBar, { borderBottomColor: palette.hair }]}>
          {visibleTabs.map((item) => {
            const active = tab === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setTab(item.id)}
                style={[
                  styles.tabButton,
                  { borderBottomColor: active ? palette.ink : "transparent" },
                ]}
              >
                <Text style={[styles.tabLabel, { color: active ? palette.ink : palette.muted }]}>
                  {messages(item.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {tab === "work" ? (
          <View style={styles.sectionBody}>
            {agentTasks.length === 0 ? (
              <Text style={[styles.mutedHint, { color: palette.muted }]}>
                {gt("No work log yet")}
              </Text>
            ) : (
              agentTasks.map((task) => {
                const status = clubTaskDisplayStatus(task, {
                  participants: participantsByKey.get(
                    clubTaskParticipantKey(task.environmentId, task.id),
                  ),
                });
                const headerCode = resolveClubTaskHeaderCode({
                  thread: task,
                  localTaskNumber: task.source.taskNumber,
                  hubRoomsById,
                });
                const taskCode =
                  headerCode.taskCode ??
                  formatClubTaskCode(headerCode.kind, headerCode.taskNumber, messages);
                return (
                  <Pressable
                    key={task.id}
                    accessibilityRole="button"
                    onPress={() =>
                      navigation.dispatch(
                        StackActions.push("Thread", {
                          environmentId: task.environmentId,
                          threadId: task.id,
                        }),
                      )
                    }
                    style={({ pressed }) => [
                      styles.card,
                      {
                        backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                        borderColor: palette.hair,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={2}
                      style={[styles.workRecordTitle, { color: palette.ink }]}
                    >
                      <WorkRecordTitle task={task} />
                    </Text>
                    <View style={styles.workMetaRow}>
                      <Text
                        style={[
                          styles.metaText,
                          { color: palette.muted, fontVariant: ["tabular-nums"] },
                        ]}
                      >
                        {[taskCode, formatClubDisplayTime(task.createdAt, nowMs, "stamp")]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                      {status ? (
                        <View style={styles.workStatusRow}>
                          <View
                            style={[
                              styles.workStatusDot,
                              { backgroundColor: palette[status.tone] },
                            ]}
                          />
                          <Text style={[styles.metaText, { color: palette[status.tone] }]}>
                            {resolveMessage(status.label)}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })
            )}
          </View>
        ) : null}

        {tab === "capabilities" ? (
          <View style={styles.sectionBody}>
            <View style={styles.rowBetween}>
              <Text style={[styles.sectionHeading, { color: palette.ink }]}>
                {gt("Capabilities")}
              </Text>
              <View style={styles.capabilitiesMetaRow}>
                <Text
                  style={[styles.metaText, { color: palette.muted, fontVariant: ["tabular-nums"] }]}
                >
                  {starredSkills.length + userSkills.length}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("Refresh capabilities")}
                  disabled={refreshingSkills}
                  hitSlop={Platform.OS === "android" ? 10 : 8}
                  onPress={() => void handleRefreshSkills()}
                  style={styles.refreshIconButton}
                >
                  {refreshingSkills ? (
                    <ActivityIndicator size="small" color={palette.muted} />
                  ) : (
                    <SymbolView name="arrow.clockwise" size={14} tintColor={palette.muted} />
                  )}
                </Pressable>
              </View>
            </View>
            {starredSkills.length === 0 && userSkills.length === 0 && systemSkills.length === 0 ? (
              <Text style={[styles.mutedHint, { color: palette.muted }]}>
                {gt("The current runtime hasn't reported any skills")}
              </Text>
            ) : (
              <>
                {starredSkills.length > 0 ? (
                  <View style={styles.starredSkillsSection}>
                    <View style={styles.starredSkillsHeader}>
                      <SymbolView name="star.fill" size={12} tintColor="#f59e0b" />
                      <Text style={[styles.metaText, { color: palette.muted }]}>
                        {gt("Starred")} · {starredSkills.length}
                      </Text>
                    </View>
                    <View style={styles.skillGrid}>
                      {starredSkills.map((skill) => renderMobileSkillCard(skill, "starred"))}
                    </View>
                  </View>
                ) : null}

                {userSkills.length > 0 ? (
                  <View style={styles.skillGrid}>
                    {(showAllSkills ? userSkills : userSkills.slice(0, 6)).map((skill) =>
                      renderMobileSkillCard(skill, "user"),
                    )}
                  </View>
                ) : null}

                {userSkills.length > 6 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setShowAllSkills((current) => !current)}
                    style={({ pressed }) => [
                      styles.skillToggleRow,
                      { opacity: pressed ? 0.65 : 1 },
                    ]}
                  >
                    <Text style={[styles.skillToggleText, { color: palette.ink }]}>
                      {showAllSkills
                        ? gt("Show less")
                        : gt("All capabilities ({count})", { count: userSkills.length })}
                    </Text>
                  </Pressable>
                ) : null}

                {systemSkills.length > 0 ? (
                  <View style={styles.systemSkillsBox}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setShowSystemSkills((current) => !current)}
                      style={({ pressed }) => [
                        styles.systemSkillToggle,
                        { opacity: pressed ? 0.65 : 1 },
                      ]}
                    >
                      <SymbolView
                        name={showSystemSkills ? "chevron.down" : "chevron.right"}
                        size={12}
                        tintColor={palette.muted}
                      />
                      <Text
                        style={[
                          styles.metaText,
                          { color: palette.muted, fontVariant: ["tabular-nums"] },
                        ]}
                      >
                        {gt("System skills · {count}", { count: systemSkills.length })}
                      </Text>
                    </Pressable>
                    {showSystemSkills ? (
                      <View style={styles.skillGrid}>
                        {systemSkills.map((skill) => renderMobileSkillCard(skill, "system"))}
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </>
            )}
          </View>
        ) : null}

        {tab === "files" ? (
          <View style={styles.sectionBody}>
            <View style={styles.fileSection}>
              <View style={[styles.rowBetween, styles.fileSectionHeader]}>
                <Text style={[styles.sectionHeading, { color: palette.ink }]}>
                  {gt("Agent memory")}
                </Text>
                {memoryReadyToEdit ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setEditingMemoryVersion(currentAgentMemory?.version ?? 0);
                      setMemoryDraft(currentAgentMemory?.content ?? "");
                      setEditingMemory(true);
                    }}
                    style={styles.inlineButton}
                  >
                    <Text style={[styles.inlineButtonText, { color: palette.statusRunning }]}>
                      {gt("Edit")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                {editingMemory ? (
                  <View style={styles.editorStack}>
                    <TextInput
                      accessibilityLabel={gt("Edit agent memory")}
                      multiline
                      value={memoryDraft}
                      onChangeText={setMemoryDraft}
                      style={[
                        styles.textArea,
                        {
                          color: palette.ink,
                          backgroundColor: palette.canvas,
                          borderColor: palette.hair,
                        },
                      ]}
                    />
                    <View style={styles.editorActions}>
                      <Pressable
                        accessibilityRole="button"
                        disabled={savingMemory}
                        onPress={() => {
                          setEditingMemory(false);
                        }}
                        style={[styles.secondaryButton, { borderColor: palette.hair }]}
                      >
                        <Text style={[styles.secondaryButtonLabel, { color: palette.ink }]}>
                          {gt("Cancel")}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        disabled={savingMemory}
                        onPress={() => void handleSaveMemory()}
                        style={[styles.primaryButton, { backgroundColor: palette.ink }]}
                      >
                        <Text style={[styles.primaryButtonLabel, { color: palette.canvas }]}>
                          {savingMemory ? gt("Saving…") : gt("Save")}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : !canReadMemory ? (
                  <Text style={[styles.cardEmptyText, { color: palette.muted }]}>
                    {gt("This connection can't view agent memory")}
                  </Text>
                ) : memoryError ? (
                  <View style={styles.memoryErrorRow}>
                    <Text
                      style={[
                        styles.cardEmptyText,
                        styles.flexText,
                        { color: palette.statusFailed },
                      ]}
                    >
                      {memoryError}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt("Retry loading agent memory")}
                      onPress={() => notifyAgentMemoryChanged(environmentId, agentId)}
                      style={styles.retryButton}
                    >
                      <Text style={[styles.retryLabel, { color: palette.statusRunning }]}>
                        {gt("Retry")}
                      </Text>
                    </Pressable>
                  </View>
                ) : currentAgentMemory === null ? (
                  <Text style={[styles.cardEmptyText, { color: palette.muted }]}>
                    {gt("Loading…")}
                  </Text>
                ) : !currentAgentMemory.content.trim() ? (
                  <Text style={[styles.cardEmptyText, { color: palette.muted }]}>
                    {gt("No agent memory yet")}
                  </Text>
                ) : (
                  <Text selectable style={[styles.memoryText, { color: palette.body }]}>
                    {currentAgentMemory.content}
                  </Text>
                )}
              </View>
            </View>

            <View style={styles.fileSection}>
              <View style={[styles.rowBetween, styles.fileSectionHeader]}>
                <Text style={[styles.sectionHeading, { color: palette.ink }]}>
                  {gt("Direct chat files")}
                </Text>
              </View>
              {sharedFiles.length === 0 ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.hair },
                  ]}
                >
                  <Text style={[styles.cardEmptyText, { color: palette.muted }]}>
                    {gt("No shared files yet")}
                  </Text>
                </View>
              ) : (
                sharedFiles.map(({ key, createdAt, attachment }) => (
                  <Pressable
                    key={key}
                    accessibilityRole="button"
                    onPress={() =>
                      navigation.dispatch(
                        StackActions.push("ThreadAttachment", {
                          environmentId,
                          threadId,
                          attachmentId: attachment.id,
                          name: attachment.name,
                          mimeType: attachment.mimeType,
                          sizeBytes: attachment.sizeBytes,
                        }),
                      )
                    }
                    style={({ pressed }) => [
                      styles.card,
                      {
                        backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                        borderColor: palette.hair,
                      },
                    ]}
                  >
                    <Text numberOfLines={1} style={[styles.cardTitle, { color: palette.ink }]}>
                      {attachment.name}
                    </Text>
                    <Text style={[styles.metaText, { color: palette.muted }]}>
                      {`${formatAttachmentSize(attachment.sizeBytes)} · ${formatClubDisplayTime(createdAt, nowMs, "stamp")}`}
                    </Text>
                  </Pressable>
                ))
              )}
            </View>
          </View>
        ) : null}

        {tab === "profile" ? (
          <View style={styles.sectionBody}>
            {editingProfile ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.hair, gap: 12 },
                ]}
              >
                <View style={styles.fieldGroup}>
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>{gt("Name")}</Text>
                  <TextInput
                    accessibilityLabel={gt("Agent name")}
                    value={draftName}
                    onChangeText={setDraftName}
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

                <View style={styles.fieldGroup}>
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                    {gt("Description")}
                  </Text>
                  <TextInput
                    accessibilityLabel={gt("Description")}
                    multiline
                    value={draftDescription}
                    onChangeText={setDraftDescription}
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

                <View style={styles.fieldGroup}>
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>{gt("Runtime")}</Text>
                  {(() => {
                    const selectedProvider =
                      providers.find(
                        (provider) => provider.instanceId === draftSelection?.instanceId,
                      ) ?? null;
                    return (
                      <Menu
                        title={gt("Choose runtime")}
                        actions={providers.map((provider) => ({
                          id: provider.instanceId,
                          title: provider.displayName ?? provider.driver,
                          state:
                            draftSelection?.instanceId === provider.instanceId
                              ? ("on" as const)
                              : ("off" as const),
                        }))}
                        onPressAction={({ nativeEvent }) => {
                          if (!config) return;
                          const chosenProvider = providers.find(
                            (provider) => provider.instanceId === nativeEvent.event,
                          );
                          if (!chosenProvider) return;
                          const options = buildModelOptions(
                            config,
                            null,
                            chosenProvider.instanceId,
                            null,
                          ).filter((item) => !item.isUnavailable);
                          const chosen =
                            options.find((item) => item.isDefault) ?? options[0] ?? null;
                          if (chosen) setDraftSelection(chosen.selection);
                        }}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt("Choose runtime")}
                          style={({ pressed }) => [
                            styles.dropdownTrigger,
                            {
                              backgroundColor: pressed ? palette.surfaceRaised : palette.canvas,
                              borderColor: palette.hair,
                            },
                          ]}
                        >
                          <View style={styles.dropdownLeft}>
                            {selectedProvider ? (
                              <ProviderIcon
                                provider={selectedProvider.driver}
                                iconUrl={selectedProvider.iconUrl}
                                size={16}
                              />
                            ) : null}
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.dropdownValue,
                                { color: selectedProvider ? palette.ink : palette.muted },
                              ]}
                            >
                              {selectedProvider?.displayName ??
                                selectedProvider?.driver ??
                                gt("Choose runtime")}
                            </Text>
                          </View>
                          <SymbolView name="chevron.down" size={13} tintColor={palette.muted} />
                        </Pressable>
                      </Menu>
                    );
                  })()}
                </View>

                <View style={styles.fieldGroup}>
                  <View style={styles.rowBetween}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                      {gt("Default project")}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setDirectoryPickerOpen(true)}
                      style={styles.inlineButton}
                    >
                      <Text style={[styles.inlineButtonText, { color: palette.statusRunning }]}>
                        {gt("Browse")}
                      </Text>
                    </Pressable>
                  </View>
                  <TextInput
                    accessibilityLabel={gt("Default project path")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder={
                      draftNoProject
                        ? gt("No project selected. Enter a directory path to switch.")
                        : gt("Enter or browse a project directory path on the machine")
                    }
                    placeholderTextColor={palette.muted}
                    value={draftProjectPath}
                    onChangeText={(value) => {
                      setDraftProjectPath(value);
                      if (value.trim()) setDraftNoProject(false);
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
                  {supportsNoProject || isNoProject || envProjects.length > 0 ? (
                    <View style={styles.chipList}>
                      {supportsNoProject || isNoProject ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            setDraftNoProject(true);
                            setDraftProjectPath("");
                          }}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: draftNoProject ? palette.ink : palette.canvas,
                              borderColor: draftNoProject ? palette.ink : palette.hair,
                            },
                          ]}
                        >
                          <SymbolView
                            name="text.bubble"
                            size={13}
                            tintColor={draftNoProject ? palette.canvas : palette.muted}
                          />
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.chipText,
                              { color: draftNoProject ? palette.canvas : palette.ink },
                            ]}
                          >
                            {resolveNoProjectText(CLUB_AGENT_NO_PROJECT_MESSAGE)}
                          </Text>
                        </Pressable>
                      ) : null}
                      {envProjects.map((project) => {
                        const selected =
                          !draftNoProject && draftProjectPath.trim() === project.workspaceRoot;
                        return (
                          <Pressable
                            key={project.id}
                            accessibilityRole="button"
                            onPress={() => {
                              setDraftNoProject(false);
                              setDraftProjectPath(project.workspaceRoot);
                            }}
                            style={[
                              styles.chip,
                              {
                                backgroundColor: selected ? palette.ink : palette.canvas,
                                borderColor: selected ? palette.ink : palette.hair,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.chipText,
                                { color: selected ? palette.canvas : palette.ink },
                              ]}
                            >
                              {project.title}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>

                <View style={styles.editorActions}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => setEditingProfile(false)}
                    style={[styles.secondaryButton, { borderColor: palette.hair }]}
                  >
                    <Text style={[styles.secondaryButtonLabel, { color: palette.ink }]}>
                      {gt("Cancel")}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => void handleSaveProfile()}
                    style={[styles.primaryButton, { backgroundColor: palette.ink }]}
                  >
                    <Text style={[styles.primaryButtonLabel, { color: palette.canvas }]}>
                      {saving ? gt("Saving…") : gt("Save")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <>
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.hair, gap: 14 },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <Text style={[styles.sectionHeading, { color: palette.ink }]}>
                      {gt("Profile")}
                    </Text>
                    {editable ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={startEditProfile}
                        style={styles.inlineButton}
                      >
                        <Text style={[styles.inlineButtonText, { color: palette.statusRunning }]}>
                          {gt("Edit")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  <View style={styles.detailRow}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>{gt("Name")}</Text>
                    <Text style={[styles.detailValue, { color: palette.ink }]}>{agent.name}</Text>
                  </View>
                  <View style={styles.detailRow}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                      {gt("Description")}
                    </Text>
                    <Text style={[styles.detailValue, { color: palette.ink }]}>
                      {agent.description || gt("Not set")}
                    </Text>
                  </View>
                  <View style={styles.detailRow}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                      {gt("Runtime")}
                    </Text>
                    <Text style={[styles.detailValue, { color: palette.ink }]}>
                      {activeProvider?.displayName ?? activeProvider?.driver ?? gt("None selected")}
                    </Text>
                  </View>
                  <View style={styles.detailRow}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                      {gt("Default project")}
                    </Text>
                    {isNoProject ? (
                      <View style={styles.noProjectValueRow}>
                        <SymbolView name="text.bubble" size={14} tintColor={palette.muted} />
                        <Text style={[styles.detailValue, { color: palette.ink }]}>
                          {resolveNoProjectText(CLUB_AGENT_NO_PROJECT_MESSAGE)}
                        </Text>
                      </View>
                    ) : (
                      <Text selectable style={[styles.detailValue, { color: palette.ink }]}>
                        {defaultProject?.workspaceRoot ?? gt("Project unavailable")}
                      </Text>
                    )}
                  </View>
                </View>

                {editable ? (
                  <ClubAgentCollaborationCard agentId={agentId} agentName={agent.name} />
                ) : null}

                {editable ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Delete agent {name}", { name: agent.name })}
                    disabled={saving}
                    onPress={handleDeleteAgent}
                    style={({ pressed }) => [
                      styles.deleteAgentButton,
                      {
                        backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                        borderColor: palette.hair,
                      },
                    ]}
                  >
                    <SymbolView name="trash" size={16} tintColor={palette.statusFailed} />
                    <Text style={[styles.deleteAgentLabel, { color: palette.statusFailed }]}>
                      {gt("Delete agent")}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            )}
          </View>
        ) : null}
      </NativeScrollView>

      <ClubProjectDirectoryModal
        visible={directoryPickerOpen}
        environmentId={environmentId}
        initialPath={draftProjectPath || defaultProject?.workspaceRoot || "~"}
        onSelect={(selectedPath) => {
          setDraftNoProject(false);
          setDraftProjectPath(selectedPath);
        }}
        onClose={() => setDirectoryPickerOpen(false)}
      />

      <ClubAvatarPickerModal
        visible={avatarOpen}
        environmentId={environmentId}
        agentId={agentId}
        agentName={agent.name}
        currentAvatarUrl={agent.avatarUrl ?? null}
        saving={saving}
        onClose={() => setAvatarOpen(false)}
        onSelect={async (url) => {
          const ok = await saveAgentPatch({ avatarUrl: url });
          if (ok) setAvatarOpen(false);
        }}
      />
      <ClubForwardModal
        visible={forwardSkillPayload !== null}
        payload={forwardSkillPayload}
        onClose={() => setForwardSkillPayload(null)}
        onSend={async ({ targets, note, payload }) => {
          const result = await executeMobileClubForward({
            failureMessage: gt("Couldn't forward"),
            payload,
            targets,
            note,
            sourceUserName: hubState.account,
            packageSkill: async (args) => unwrapClubSkillCommandResult(await packageSkill(args)),
            deliverSkillToAgent: async (args) =>
              unwrapClubSkillCommandResult(await deliverSkillToAgent(args)),
          });
          if (result.succeeded.length > 0 && result.failed.length === 0) {
            Dialog.alert(
              gt("Forwarded"),
              gt("Forwarded Skill to {count} recipient(s)", { count: result.succeeded.length }),
            );
          }
          return result;
        }}
      />
    </KeyboardAvoidingView>
  );
}

// 协同开关存在 Hub 上（HubAgent.mentionable），与建群面板的「公开群」开关同一样式。
function ClubAgentCollaborationCard(props: { agentId: string; agentName: string }) {
  const palette = useClubMobilePalette();
  const gt = useGT();
  const hub = useClubHubState();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const connected = hub.status === "connected";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 连上 Hub 后读取该 Agent 在 Hub 上的协同状态。
  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    searchClubHubAgents({ owner: "me", q: props.agentName, limit: 20 })
      .then((agents) => {
        if (!cancelled) {
          setEnabled(agents.find((item) => item.id === props.agentId)?.mentionable ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) setEnabled(null);
      });
    return () => {
      cancelled = true;
    };
  }, [connected, props.agentId, props.agentName]);
  // Agent 尚未在 Hub 上注册（如未连接 Club）时没有可设置的协同状态。
  if (!connected || enabled === null) return null;
  const change = (next: boolean) => {
    setSaving(true);
    setClubHubAgentCollaboration(props.agentId, next)
      .then((agent) => setEnabled(agent.mentionable))
      .catch(() => Dialog.alert(gt("Couldn't update setting"), gt("Try again later")))
      .finally(() => setSaving(false));
  };
  return (
    <View style={[styles.collaborationCard, { backgroundColor: palette.surfaceRaised }]}>
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <SymbolView
            name="person.2"
            size={14}
            tintColor={enabled ? palette.statusRunning : palette.muted}
          />
          <Text style={[styles.collaborationTitle, { color: palette.ink }]}>
            {gt("Allow collaboration")}
          </Text>
        </View>
        <Text style={[styles.collaborationSub, { color: palette.muted }]}>
          {enabled
            ? gt(
                "On: others can request this agent's collaboration in group chats or tasks, pending your approval",
              )
            : gt(
                "When off, others' collaboration requests are declined automatically. When on, you approve each one.",
              )}
        </Text>
      </View>
      <Switch
        accessibilityLabel={gt("Allow collaboration")}
        value={enabled}
        disabled={saving}
        onValueChange={change}
      />
    </View>
  );
}

export function ClubAvatarPickerModal(props: {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly agentId: string;
  readonly agentName: string;
  readonly currentAvatarUrl: string | null;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSelect: (avatarUrl: string) => Promise<void>;
}) {
  if (!props.visible) return null;
  return (
    <ClubAvatarPickerModalBody
      environmentId={props.environmentId}
      agentId={props.agentId}
      agentName={props.agentName}
      currentAvatarUrl={props.currentAvatarUrl}
      saving={props.saving}
      onClose={props.onClose}
      onSelect={props.onSelect}
    />
  );
}

function ClubAvatarPickerModalBody(props: {
  readonly environmentId: EnvironmentId | null;
  readonly agentId: string;
  readonly agentName: string;
  readonly currentAvatarUrl: string | null;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSelect: (avatarUrl: string) => Promise<void>;
}) {
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const [packId, setPackId] = useState<(typeof CLUB_AVATAR_PACKS)[number]["id"]>(
    CLUB_AVATAR_PACKS[0].id,
  );
  const urls = useMemo(() => clubAvatarPackUrls(packId), [packId]);

  return (
    <Sheet
      title={gt("Change avatar")}
      headerMode="inline"
      initialDetent={0.72}
      onClose={props.onClose}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.packTabsScroll}
        contentContainerStyle={styles.packTabs}
      >
        {CLUB_AVATAR_PACKS.map((pack) => {
          const active = pack.id === packId;
          return (
            <Pressable
              key={pack.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              hitSlop={Platform.OS === "android" ? { top: 9, bottom: 9 } : { top: 7, bottom: 7 }}
              onPress={() => setPackId(pack.id)}
              style={[
                styles.packChip,
                {
                  backgroundColor: active ? palette.ink : palette.surfaceRaised,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[styles.packChipText, { color: active ? palette.canvas : palette.ink }]}
              >
                {pack.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <ScrollView
        contentContainerStyle={[styles.avatarGrid, { paddingBottom: Math.max(insets.bottom, 16) }]}
      >
        {urls.map((url) => {
          const selected = props.currentAvatarUrl === url;
          return (
            <View key={url} style={styles.avatarCell}>
              <Pressable
                accessibilityRole="button"
                disabled={props.saving}
                onPress={() => void props.onSelect(url)}
                style={[
                  styles.avatarOption,
                  {
                    borderColor: selected ? palette.ink : "transparent",
                  },
                ]}
              >
                <ClubAvatar
                  environmentId={props.environmentId}
                  avatarId={props.agentId}
                  avatarUrl={url}
                  name={props.agentName}
                  size={56}
                  fontSize={22}
                />
              </Pressable>
            </View>
          );
        })}
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  collaborationCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderRadius: 14,
    padding: 12,
  },
  collaborationTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  collaborationSub: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 17 },
  screen: { flex: 1 },
  scrollContent: { paddingBottom: 32 },
  emptyState: { flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 24 },
  emptyTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  emptySubtitle: { fontSize: CLUB_FONT_SIZE.footnote },
  headerBlock: { alignItems: "center", paddingTop: 12, paddingBottom: 16, gap: 8 },
  avatarButton: { position: "relative" },
  avatarEditBadge: {
    position: "absolute",
    right: 0,
    bottom: 0,
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  agentName: { fontSize: CLUB_FONT_SIZE.title, fontWeight: "700" },
  runtimeRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  runtimeLabel: { fontSize: CLUB_FONT_SIZE.label },
  tabBar: {
    flexDirection: "row",
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    marginBottom: 12,
  },
  tabButton: {
    flex: 1,
    minHeight: Platform.OS === "android" ? 48 : 44,
    alignItems: "center",
    justifyContent: "center",
    borderBottomWidth: 2,
  },
  tabLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  sectionBody: { paddingHorizontal: 16, gap: 10 },
  sectionHeading: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  mutedHint: { fontSize: CLUB_FONT_SIZE.footnote, lineHeight: 20, paddingVertical: 8 },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 6,
  },
  cardTitle: { flex: 1, fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  workRecordTitle: { fontSize: CLUB_FONT_SIZE.body, lineHeight: 22, fontWeight: "600" },
  workMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  workStatusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  workStatusDot: { width: 6, height: 6, borderRadius: 3 },
  cardDesc: { fontSize: CLUB_FONT_SIZE.label, lineHeight: 19 },
  metaText: { fontSize: CLUB_FONT_SIZE.label },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  inlineButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 8,
    justifyContent: "center",
  },
  inlineButtonText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  capabilitiesMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  refreshIconButton: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  skillGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    rowGap: 8,
  },
  skillCard: {
    width: "48.8%",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4,
  },
  skillTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  skillTitle: {
    flex: 1,
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 19,
    fontWeight: "600",
  },
  skillNewText: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.4,
  },
  starredSkillsSection: {
    gap: 8,
    marginBottom: 4,
  },
  starredSkillsHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  skillDesc: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 16,
  },
  skillToggleRow: {
    alignSelf: "flex-start",
    minHeight: Platform.OS === "android" ? 48 : 44,
    justifyContent: "center",
    paddingVertical: 4,
  },
  skillToggleText: {
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "600",
  },
  systemSkillToggle: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: Platform.OS === "android" ? 48 : 44,
    gap: 6,
    paddingVertical: 4,
  },
  systemSkillsBox: { gap: 8, marginTop: 2 },
  fileSection: { gap: 8, marginBottom: 6 },
  fileSectionHeader: { paddingHorizontal: 4, minHeight: 28 },
  cardEmptyText: { fontSize: CLUB_FONT_SIZE.footnote, lineHeight: 20, paddingVertical: 2 },
  memoryText: { fontSize: CLUB_FONT_SIZE.footnote, lineHeight: 21 },
  editorStack: { gap: 10, marginTop: 6 },
  editorActions: { flexDirection: "row", justifyContent: "flex-end", gap: 10 },
  fieldGroup: { gap: 6 },
  fieldLabel: { fontSize: CLUB_FONT_SIZE.label },
  detailRow: { gap: 4 },
  detailValue: { fontSize: CLUB_FONT_SIZE.body, lineHeight: 22 },
  textInput: {
    minHeight: 42,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: CLUB_FONT_SIZE.body,
  },
  dropdownTrigger: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  dropdownLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  dropdownValue: {
    flex: 1,
    fontSize: CLUB_FONT_SIZE.body,
    fontWeight: "500",
  },
  textArea: {
    minHeight: 120,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: CLUB_FONT_SIZE.footnote,
    textAlignVertical: "top",
  },
  chipList: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
  },
  chipText: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "500" },
  noProjectValueRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  secondaryButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryButtonLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  primaryButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryButtonLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  startChatButton: {
    marginTop: 10,
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 22,
    borderRadius: 999,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  startChatButtonLabel: { fontSize: CLUB_FONT_SIZE.body, lineHeight: 20, fontWeight: "600" },
  deleteAgentButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    minHeight: 46,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 6,
  },
  deleteAgentLabel: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  memoryErrorRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  flexText: { flex: 1, minWidth: 0 },
  retryButton: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
  retryLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  packTabsScroll: {
    flexGrow: 0,
    flexShrink: 0,
  },
  packTabs: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingBottom: 12,
    gap: 8,
  },
  packChip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: clubMobileRadius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  packChipText: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "600" },
  avatarGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    paddingHorizontal: 12,
    paddingBottom: 16,
    rowGap: 10,
  },
  avatarCell: {
    width: "20%",
    alignItems: "center",
    justifyContent: "center",
  },
  avatarOption: {
    padding: 3,
    borderRadius: 32,
    borderWidth: 2,
  },
});
