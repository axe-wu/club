import {
  AuthSettingsWriteScope,
  ProjectId,
  type ClubAgent,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { useNavigate } from "@tanstack/react-router";
import {
  FileIcon,
  FolderIcon,
  HistoryIcon,
  MessageSquareDashedIcon,
  MoreHorizontalIcon,
  PencilIcon,
  UsersRoundIcon,
  WrenchIcon,
  UserRoundIcon,
} from "lucide-react";
import { T, msg, useGT, useMessages } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import deletedAgentIllustration from "../assets/club-agent-deleted.png";
import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { ThreadRowLeadingStatus } from "../components/ThreadStatusIndicators";
import { Button } from "../components/ui/button";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { ensureLocalApi } from "../localApi";
import { resolveAppModelSelectionForInstance } from "../modelSelection";
import { useProjects, useQuietThreadShell, useServerConfigs } from "../state/entities";
import { useEnvironmentProviders } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { ClubAvatar } from "./ClubAvatar";
import { ClubAgentAvatarPicker } from "./ClubAgentAvatar";
import { ClubAgentCapabilities } from "./ClubAgentCapabilities";
import { ClubAgentFiles } from "./ClubAgentFiles";
import { ClubAgentWork } from "./ClubAgentWork";
import {
  CLUB_AGENT_NO_PROJECT_LABEL,
  CLUB_AGENT_NO_PROJECT_VALUE,
  filterSelectableClubProjects,
  findClubAgentProject,
  isClubAgentNoProject,
} from "./clubAgentWorkspace";
import { searchClubHubAgents, setClubHubAgentCollaboration, useClubHubState } from "./clubHubStore";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { ClubProjectBrowseButton, useRegisterExistingProject } from "./ClubProjectDirectory";

const tabs = [
  { id: "work", label: msg("Work log"), Icon: HistoryIcon },
  { id: "capabilities", label: msg("Capabilities"), Icon: WrenchIcon },
  { id: "files", label: msg("Files"), Icon: FileIcon },
  { id: "profile", label: msg("Profile", { $context: "Agent profile tab" }), Icon: UserRoundIcon },
] as const;

type ClubAgentProfileTab = (typeof tabs)[number]["id"];

// 工作记录与文件含主人的私聊内容，只对 Agent 主人开放；非主人只看档案与能力。
const OWNER_ONLY_TABS: ReadonlySet<ClubAgentProfileTab> = new Set(["work", "files"]);

type ClubThreadShell = NonNullable<ReturnType<typeof useQuietThreadShell>>;

export function ClubAgentProfile({
  threadRef,
  onRevealMessage,
}: {
  threadRef: ScopedThreadRef;
  onRevealMessage: (messageId: MessageId) => void;
}) {
  const gt = useGT();
  const thread = useQuietThreadShell(threadRef);
  const settings = useEnvironmentSettings(threadRef.environmentId);
  const agentId = thread?.club?.agentId;
  const agent = agentId ? settings.clubAgents[agentId] : undefined;
  const layout = useClubWorkspaceLayout();
  const navigate = useNavigate();
  if (!thread || !agent || !agentId) {
    return (
      <div
        data-club-agent-deleted=""
        className="club-agent-profile flex h-full min-h-0 flex-col items-center justify-center px-6 py-10 text-center"
      >
        <img
          src={deletedAgentIllustration}
          alt={gt("Agent not found")}
          width={200}
          height={240}
          draggable={false}
          className="mb-5 h-auto w-50 max-w-full select-none dark:brightness-95"
        />
        <p className="text-sm font-medium text-foreground">{gt("Agent not found")}</p>
        <p className="mt-1.5 max-w-[24ch] text-xs leading-relaxed text-muted-foreground">
          <T>You can still view past conversations.</T>
        </p>
      </div>
    );
  }
  return (
    <ClubAgentProfileBody
      environmentId={threadRef.environmentId}
      agentId={agentId}
      agent={agent}
      thread={thread}
      threadRef={threadRef}
      initialTab="work"
      onRevealMessage={onRevealMessage}
      onRemoved={() => {
        layout?.setTaskOpen(false);
        void navigate({ to: "/" });
      }}
    />
  );
}

export function ClubMemberAgentProfile({
  environmentId,
  agentId,
  agent,
  dmThreadRef,
  actions,
  onRevealMessage,
  onRemoved,
}: {
  environmentId: EnvironmentId;
  agentId: string;
  agent: ClubAgent;
  dmThreadRef: ScopedThreadRef | null;
  actions: ReactNode;
  onRevealMessage: (threadRef: ScopedThreadRef, messageId: MessageId) => void;
  onRemoved: () => void;
}) {
  const thread = useQuietThreadShell(dmThreadRef);
  return (
    <ClubAgentProfileBody
      environmentId={environmentId}
      agentId={agentId}
      agent={agent}
      thread={thread}
      // 私聊尚未建立时没有工作记录与文件可看，只给档案与能力。
      threadRef={thread ? dmThreadRef : null}
      initialTab="profile"
      actions={actions}
      onRevealMessage={(messageId) => {
        if (dmThreadRef) onRevealMessage(dmThreadRef, messageId);
      }}
      onRemoved={onRemoved}
    />
  );
}

function ClubAgentProfileBody({
  environmentId,
  agentId,
  agent,
  thread,
  threadRef,
  initialTab,
  actions,
  onRevealMessage,
  onRemoved,
}: {
  environmentId: EnvironmentId;
  agentId: string;
  agent: ClubAgent;
  thread: ClubThreadShell | null;
  threadRef: ScopedThreadRef | null;
  initialTab: ClubAgentProfileTab;
  actions?: ReactNode;
  onRevealMessage: (messageId: MessageId) => void;
  onRemoved: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const provider = (useEnvironmentProviders().get(environmentId) ?? []).find(
    (item) => item.instanceId === agent.modelSelection?.instanceId,
  );
  const editable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const [selectedTab, setTab] = useState<ClubAgentProfileTab>(initialTab);
  const [editing, setEditing] = useState(false);
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const visibleTabs = tabs.filter(
    ({ id }) => !OWNER_ONLY_TABS.has(id) || (editable && threadRef !== null),
  );
  const tab = visibleTabs.some(({ id }) => id === selectedTab) ? selectedTab : "profile";
  const save = async (next: Partial<ClubAgent>) => {
    setSaving(true);
    setError("");
    const result = await update({
      environmentId,
      input: { patch: { clubAgents: { [agentId]: next } } },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setError(m(msg("Couldn't save the profile")));
      return false;
    }
    return true;
  };
  const remove = async () => {
    if (
      !(await ensureLocalApi().dialogs.confirm(
        m(msg("Delete Agent “{name}”?", { name: agent.name })),
        {
          variant: "destructive",
        },
      ))
    )
      return;
    const result = await update({
      environmentId,
      input: { patch: { clubAgents: { [agentId]: null } } },
    });
    if (result._tag === "Success") onRemoved();
  };
  return (
    <div
      data-club-agent-profile={agentId}
      className="club-agent-profile flex h-full min-h-0 flex-col"
    >
      <header className="relative flex shrink-0 flex-col items-center gap-2 p-5">
        {editable ? (
          <div data-club-agent-menu="" className="absolute right-3 top-3">
            <Menu>
              <MenuTrigger
                render={<Button variant="ghost" size="icon-sm" aria-label={gt("Agent menu")} />}
              >
                <MoreHorizontalIcon className="size-4" />
              </MenuTrigger>
              <MenuPopup>
                <MenuItem
                  onClick={() => {
                    setTab("profile");
                    setEditing(true);
                  }}
                >
                  {gt("Edit profile")}
                </MenuItem>
                <MenuItem onClick={() => setAvatarOpen(true)}>{gt("Change avatar")}</MenuItem>
                {!agent.setupStep || agent.setupStep === "done" ? (
                  <>
                    <MenuSeparator />
                    <MenuItem variant="destructive" onClick={() => void remove()}>
                      <T>Delete Agent</T>
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
          </div>
        ) : null}
        <button
          type="button"
          aria-label={gt("Change avatar")}
          disabled={!editable}
          onClick={() => setAvatarOpen(true)}
          className="rounded-full focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ClubAvatar avatarId={agentId} name={agent.name} avatarUrl={agent.avatarUrl} size={80} />
        </button>
        <h2 className="text-base font-medium">{agent.name}</h2>
        <div className="flex items-center gap-2" aria-label={gt("Session status")}>
          {thread ? <ThreadRowLeadingStatus thread={thread} clubStyle /> : null}
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {provider ? (
              <ProviderInstanceIcon
                driverKind={provider.driver}
                displayName={provider.displayName ?? provider.driver}
                acpRegistryIconUrl={provider.iconUrl}
                size="compact"
              />
            ) : null}
            {provider?.displayName ?? provider?.driver ?? gt("No runtime selected")}
          </span>
        </div>
        {actions ? <div className="mt-1 flex items-center gap-2">{actions}</div> : null}
      </header>
      <div data-club-content-toolbar="" className="flex shrink-0 items-center gap-1">
        <ToggleGroup
          className="w-full"
          size="workspace"
          variant="workspace"
          value={[tab]}
          role="tablist"
          aria-label={gt("Agent details")}
        >
          {visibleTabs.map(({ id, label, Icon }) => (
            <Toggle
              key={id}
              className="min-w-0 flex-1"
              value={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
            >
              <Icon className="size-3.5" />
              <span className="club-profile-tab-label">{messages(label)}</span>
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      {error ? (
        <p role="alert" className="px-4 pt-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {tab === "work" && threadRef ? (
        <ClubAgentWork threadRef={threadRef} onRevealMessage={onRevealMessage} />
      ) : tab === "capabilities" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ClubAgentCapabilities agent={agent} environmentId={environmentId} />
        </div>
      ) : tab === "files" && threadRef ? (
        <ClubAgentFiles
          agentId={agentId}
          agent={agent}
          threadRef={threadRef}
          onRevealMessage={onRevealMessage}
        />
      ) : null}
      <div hidden={tab !== "profile"} className="min-h-0 flex-1 overflow-y-auto p-5">
        {editing && editable ? (
          <ClubAgentEditor
            key={agentId}
            agent={agent}
            environmentId={environmentId}
            disabled={saving}
            onCancel={() => setEditing(false)}
            onSave={async (next) => {
              if (await save(next)) setEditing(false);
            }}
          />
        ) : (
          <ClubAgentDetails
            agentId={agentId}
            agent={agent}
            environmentId={environmentId}
            owner={editable}
            onEdit={editable ? () => setEditing(true) : undefined}
          />
        )}
      </div>
      {avatarOpen && editable ? (
        <ClubAgentAvatarPicker
          agent={agent}
          onClose={() => setAvatarOpen(false)}
          onSave={(avatarUrl) => save({ avatarUrl })}
        />
      ) : null}
    </div>
  );
}

const CUSTOM_PROJECT_VALUE = "__club_custom_project__";

function ClubAgentDetails({
  agent,
  environmentId,
  owner,
  onEdit,
  agentId,
}: {
  agent: ClubAgent;
  environmentId: EnvironmentId;
  owner: boolean;
  onEdit?: (() => void) | undefined;
  agentId: string;
}) {
  const projects = useProjects();
  const scratchWorkspaceRoot = useServerConfigs().get(environmentId)?.scratchWorkspaceRoot;
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const rawProject = projects.find(
    (item) => item.environmentId === environmentId && item.id === agent.defaultProjectId,
  );
  const isNoProject = isClubAgentNoProject(agent, rawProject, scratchWorkspaceRoot);
  const provider = providers.find((item) => item.instanceId === agent.modelSelection?.instanceId);
  const gt = useGT();
  return (
    <div data-club-profile-details="">
      <div className="mb-4 flex items-center justify-between">
        <span className="text-sm font-medium">
          {gt("Profile", { $context: "Agent profile tab" })}
        </span>
        {onEdit ? (
          <Button variant="ghost" size="icon-sm" aria-label={gt("Edit profile")} onClick={onEdit}>
            <PencilIcon className="size-4" />
          </Button>
        ) : null}
      </div>
      <dl className="space-y-4 text-sm">
        <div>
          <dt className="text-muted-foreground">{gt("Name")}</dt>
          <dd className="mt-1">{agent.name}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {gt("Identity", { $context: "Agent profile field describing who the Agent is" })}
          </dt>
          <dd className="mt-1 whitespace-pre-wrap">{agent.description || gt("Not filled in")}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{gt("Runtime")}</dt>
          <dd className="mt-1">
            {provider?.displayName ?? provider?.driver ?? gt("Not selected")}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{gt("Default project")}</dt>
          <dd className="mt-1 break-all">
            {isNoProject ? (
              <span className="inline-flex items-center gap-1.5">
                <MessageSquareDashedIcon
                  className="size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span>{CLUB_AGENT_NO_PROJECT_LABEL}</span>
              </span>
            ) : (
              (rawProject?.workspaceRoot ?? gt("Project unavailable"))
            )}
          </dd>
        </div>
      </dl>
      {owner ? <ClubAgentCollaborationSetting agentId={agentId} agentName={agent.name} /> : null}
    </div>
  );
}

// 协同开关存在 Hub 上（HubAgent.mentionable），与建群面板的「公开群」开关同一样式。
function ClubAgentCollaborationSetting({
  agentId,
  agentName,
}: {
  agentId: string;
  agentName: string;
}) {
  const gt = useGT();
  const hub = useClubHubState();
  const [loadedState, setLoadedState] = useState<{
    readonly key: string;
    readonly enabled: boolean | null;
  }>({ key: "", enabled: null });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connected = hub.status === "connected";
  const hubSessionKey = hub.url && hub.userId ? `${hub.url}:${hub.userId}` : "";
  const [lastSessionKey, setLastSessionKey] = useState(hubSessionKey);
  if (lastSessionKey !== hubSessionKey) {
    setLastSessionKey(hubSessionKey);
    if (hubSessionKey === "") {
      setLoadedState({ key: "", enabled: null });
    }
  }
  const targetKey = hubSessionKey ? `${hubSessionKey}:${agentId}:${agentName}` : "";
  const loaded = targetKey !== "" && loadedState.key === targetKey && loadedState.enabled !== null;
  const enabled = loaded ? loadedState.enabled : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 连上 Hub 后读取该 Agent 在 Hub 上的协同状态；瞬断重连期间复用已有结果。
  useEffect(() => {
    if (!connected || !targetKey || loaded) return;
    let cancelled = false;
    searchClubHubAgents({ owner: "me", q: agentName, limit: 20 })
      .then((agents) => {
        if (!cancelled) {
          setLoadedState({
            key: targetKey,
            enabled: agents.find((item) => item.id === agentId)?.mentionable ?? null,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setLoadedState({ key: "", enabled: null });
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, agentName, connected, loaded, targetKey]);
  // Agent 尚未在 Hub 上注册（如未连接 Club）时没有可设置的协同状态。
  if (enabled === null) return null;
  const change = async (next: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const updated = await setClubHubAgentCollaboration(agentId, next);
      setLoadedState({ key: targetKey, enabled: updated.mentionable });
    } catch {
      setError(m(msg("Couldn't update the setting. Try again later.")));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="mt-6" data-club-agent-collaboration="">
      <div
        onClick={(event) => {
          if (saving || (event.target as HTMLElement).closest('[role="switch"]')) return;
          void change(!enabled);
        }}
        className="flex cursor-pointer items-center justify-between gap-3 rounded-lg bg-muted/60 px-2.5 py-2 transition-colors hover:bg-muted/85"
      >
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
            <UsersRoundIcon
              className={
                enabled
                  ? "size-3.5 shrink-0 text-primary"
                  : "size-3.5 shrink-0 text-muted-foreground"
              }
              aria-hidden="true"
            />
            <span>{gt("Allow collaboration")}</span>
          </span>
          <span className="text-xs text-muted-foreground">
            {enabled
              ? gt(
                  "On: others can request this Agent's collaboration in group chats or tasks, pending your approval",
                )
              : gt(
                  "Off: collaboration requests are declined automatically. Turn on to approve each one yourself.",
                )}
          </span>
        </span>
        <Switch
          checked={enabled}
          disabled={saving}
          aria-label={gt("Allow collaboration")}
          onCheckedChange={(checked) => void change(checked)}
        />
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ClubAgentEditor({
  agent,
  environmentId,
  disabled,
  onCancel,
  onSave,
}: {
  agent: ClubAgent;
  environmentId: EnvironmentId;
  disabled: boolean;
  onCancel: () => void;
  onSave: (agent: ClubAgent) => Promise<void>;
}) {
  const gt = useGT();
  const allProjects = useProjects();
  const scratchWorkspaceRoot = useServerConfigs().get(environmentId)?.scratchWorkspaceRoot;
  const supportsNoProject = Boolean(scratchWorkspaceRoot);
  const projects = filterSelectableClubProjects(allProjects, environmentId, scratchWorkspaceRoot);
  const project = findClubAgentProject(
    allProjects,
    environmentId,
    agent.defaultProjectId,
    scratchWorkspaceRoot,
  );
  const visibleProjects = projects.filter(
    (item) => item.archivedAt === null || item.id === project?.id,
  );
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const settings = useEnvironmentSettings(environmentId);
  const registerProject = useRegisterExistingProject(environmentId);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [name, setName] = useState(agent.name);
  const [description, setDescription] = useState(agent.description);
  const [projectChoice, setProjectChoice] = useState<string>(() => {
    if (agent.defaultProjectId === null) return CLUB_AGENT_NO_PROJECT_VALUE;
    if (project) return project.id;
    const raw = allProjects.find(
      (item) => item.environmentId === environmentId && item.id === agent.defaultProjectId,
    );
    if (raw && isScratchProject(raw, scratchWorkspaceRoot ?? null)) {
      return CLUB_AGENT_NO_PROJECT_VALUE;
    }
    return CUSTOM_PROJECT_VALUE;
  });
  const [projectPath, setProjectPath] = useState<string>(project?.workspaceRoot ?? "");
  const [projectError, setProjectError] = useState("");
  const [registering, setRegistering] = useState(false);
  const [selection, setSelection] = useState<ModelSelection | null>(agent.modelSelection);
  const selectedProject =
    projectChoice !== CLUB_AGENT_NO_PROJECT_VALUE && projectChoice !== CUSTOM_PROJECT_VALUE
      ? visibleProjects.find((item) => item.id === projectChoice)
      : undefined;
  const busy = disabled || registering;
  const changeDirectory = (nextPath: string) => {
    setProjectPath(nextPath);
    setProjectError("");
  };
  const save = async () => {
    if (busy) return;
    let projectId: ProjectId | null = agent.defaultProjectId;
    if (projectChoice === CLUB_AGENT_NO_PROJECT_VALUE) {
      projectId = null;
    } else {
      const custom = projectChoice === CUSTOM_PROJECT_VALUE;
      if (!custom && !selectedProject) {
        setProjectError(m(msg("The selected project is unavailable")));
        return;
      }
      if (selectedProject && selectedProject.archivedAt == null) projectId = selectedProject.id;
      else {
        setRegistering(true);
        try {
          const result = await registerProject(
            selectedProject?.workspaceRoot ?? projectPath,
            project?.workspaceRoot ?? null,
          );
          if (result.kind === "interrupted") return;
          if (result.kind === "error") {
            setProjectError(
              custom ? result.message : m(msg("Couldn't restore the selected project")),
            );
            return;
          }
          projectId = result.projectId;
        } finally {
          setRegistering(false);
        }
      }
    }
    await onSave({
      ...agent,
      name: name.trim(),
      description: description.trim(),
      defaultProjectId: projectId,
      modelSelection: selection,
    });
  };
  return (
    <form
      className="space-y-4"
      data-club-profile-edit=""
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="space-y-2">
        <label htmlFor="club-agent-name" className="text-sm font-medium">
          {gt("Name")}
        </label>
        <Input
          id="club-agent-name"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          required
        />
      </div>
      <div className="space-y-2">
        <label htmlFor="club-agent-description" className="text-sm font-medium">
          {gt("Identity", { $context: "Agent profile field describing who the Agent is" })}
        </label>
        <Textarea
          id="club-agent-description"
          value={description}
          onChange={(event) => setDescription(event.currentTarget.value)}
        />
      </div>
      <div className="space-y-2">
        <label className="text-sm font-medium" htmlFor="club-agent-runtime">
          {gt("Runtime")}
        </label>
        <Select
          value={selection?.instanceId ?? ""}
          onValueChange={(value) => {
            const provider = providers.find((item) => item.instanceId === value);
            if (!provider || selection?.instanceId === provider.instanceId) return;
            if (
              provider.driver === "acpRegistry" &&
              provider.enabled &&
              provider.installed &&
              provider.nativeSessions === undefined
            ) {
              void refreshProviders({
                environmentId,
                input: { instanceId: provider.instanceId },
              });
            }
            const model = resolveAppModelSelectionForInstance(
              provider.instanceId,
              settings,
              providers,
              null,
            );
            if (model) setSelection({ instanceId: provider.instanceId, model });
          }}
          disabled={busy}
        >
          <SelectTrigger id="club-agent-runtime">
            <SelectValue placeholder={gt("Choose a runtime")} />
          </SelectTrigger>
          <SelectPopup>
            {providers.map((provider) => (
              <SelectItem key={provider.instanceId} value={provider.instanceId}>
                {provider.displayName}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="space-y-2">
        <label className="text-sm font-medium" htmlFor="club-agent-project-select">
          {gt("Default project")}
        </label>
        <Select
          value={projectChoice}
          onValueChange={(value) => {
            if (!value) return;
            setProjectChoice(value);
            setProjectError("");
            if (value === CUSTOM_PROJECT_VALUE && !projectPath.trim()) {
              setProjectPath(selectedProject?.workspaceRoot ?? project?.workspaceRoot ?? "");
            }
          }}
          disabled={busy}
        >
          <SelectTrigger id="club-agent-project-select">
            <SelectValue placeholder={gt("Choose a default project")}>
              {projectChoice === CLUB_AGENT_NO_PROJECT_VALUE ? (
                <span className="inline-flex items-center gap-2">
                  <MessageSquareDashedIcon
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span>{CLUB_AGENT_NO_PROJECT_LABEL}</span>
                </span>
              ) : selectedProject ? (
                <span className="inline-flex items-center gap-2 truncate">
                  <FolderIcon
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="truncate">{selectedProject.title}</span>
                </span>
              ) : (
                gt("Other local folder…")
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {supportsNoProject || agent.defaultProjectId === null ? (
              <SelectItem value={CLUB_AGENT_NO_PROJECT_VALUE}>
                <span className="inline-flex items-center gap-2">
                  <MessageSquareDashedIcon
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span>{CLUB_AGENT_NO_PROJECT_LABEL}</span>
                </span>
              </SelectItem>
            ) : null}
            {visibleProjects.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{item.title}</span>
                  <span className="flex min-w-0 text-xs text-muted-foreground">
                    <MiddleTruncate value={item.workspaceRoot} kind="path" />
                  </span>
                </span>
              </SelectItem>
            ))}
            <SelectItem value={CUSTOM_PROJECT_VALUE}>{gt("Other local folder…")}</SelectItem>
          </SelectPopup>
        </Select>
        {selectedProject ? (
          <p className="flex min-w-0 text-xs text-muted-foreground">
            <MiddleTruncate value={selectedProject.workspaceRoot} kind="path" />
          </p>
        ) : null}
        {projectChoice === CUSTOM_PROJECT_VALUE ? (
          <div className="flex items-center gap-2">
            <Input
              id="club-agent-project"
              value={projectPath}
              onChange={(event) => changeDirectory(event.currentTarget.value)}
              placeholder={
                agent.defaultProjectId
                  ? gt("Project unavailable. Choose or enter a path")
                  : gt("Enter a folder path")
              }
              disabled={busy}
              aria-invalid={projectError ? true : undefined}
              spellCheck={false}
            />
            <ClubProjectBrowseButton
              environmentId={environmentId}
              initialPath={projectPath.trim()}
              disabled={busy}
              onSelect={changeDirectory}
            />
          </div>
        ) : null}
        {projectError ? (
          <p role="alert" className="text-sm text-destructive">
            {projectError}
          </p>
        ) : null}
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={busy || !name.trim()}>
          <T>Save</T>
        </Button>
      </div>
    </form>
  );
}
