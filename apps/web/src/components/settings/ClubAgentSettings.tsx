import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  CommandId,
  DEFAULT_RUNTIME_MODE,
  type ClubAgent,
  type EnvironmentId,
  type ModelSelection,
  ProjectId,
  type ServerProvider,
  ThreadId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, MessageSquareDashedIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { ClubAddAgentDialog } from "../../club/ClubConversationDialogs";
import {
  CLUB_AGENT_NO_PROJECT_LABEL,
  clubAgentHasWorkspace,
  filterSelectableClubProjects,
  findClubAgentProject,
} from "../../club/clubAgentWorkspace";
import { environmentCatalog } from "../../connection/catalog";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn, newThreadId, randomUUID } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { useProjects, useThreadShells, waitForThreadShell } from "../../state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";

type SavedAgent = { readonly id: string; readonly agent: ClubAgent };

/**
 * A machine's Agents, folded under its row on the Machines page because each Agent runs on one
 * machine. Adding goes through the same guided flow as the sidebar.
 */
export function ClubMachineAgents({
  environmentId,
  machineLabel,
}: {
  readonly environmentId: EnvironmentId;
  /** Names the machine when no machine row sits above the list. */
  readonly machineLabel?: string;
}) {
  const gt = useGT();
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const settings = useEnvironmentSettings(environmentId);
  const settingsReady = useAtomValue(serverEnvironment.settingsValueAtom(environmentId)) !== null;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope) && settingsReady;
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<SavedAgent | null>(null);
  const [saving, setSaving] = useState(false);
  const agents = Object.entries(settings.clubAgents);
  const save = (id: string, agent: ClubAgent) => {
    if (saving || !canWrite || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return;
    setSaving(true);
    updateSettings(
      { clubAgents: { [id]: agent } },
      {
        onSaved: () => {
          setSaving(false);
          setEditing(null);
        },
        onFailed: () => setSaving(false),
      },
    );
  };

  return (
    <Collapsible open={open} onOpenChange={setOpen} data-club-agent-settings={environmentId}>
      <div className="flex flex-wrap items-center gap-1 px-3 pb-2 sm:px-4 sm:ps-10">
        <CollapsibleTrigger
          className="h-auto min-h-6 max-w-full"
          render={<Button size="xs" variant="ghost-muted" />}
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", open && "rotate-90")}
          />
          <span className="min-w-0 text-start whitespace-normal wrap-anywhere">
            {[machineLabel, "Agent", settingsReady ? String(agents.length) : null]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </CollapsibleTrigger>
        {canWrite ? (
          <Button size="xs" variant="ghost-muted" onClick={() => setAdding(true)}>
            <PlusIcon aria-hidden className="size-3.5" />
            <T>Add agent</T>
          </Button>
        ) : null}
      </div>
      <CollapsiblePanel>
        <div className="ps-6 sm:ps-7">
          {agents.length === 0 ? (
            <SettingsRow title={settingsReady ? gt("No agents") : gt("Loading settings…")} />
          ) : null}
          {agents.map(([id, agent]) => (
            <ClubAgentRow
              key={id}
              environmentId={environmentId}
              saved={{ id, agent }}
              settings={settings}
              providers={providers}
              canWrite={canWrite && !saving}
              settingsReady={settingsReady}
              onEdit={() => setEditing({ id, agent })}
              onUnbind={() => save(id, { ...agent, modelSelection: null })}
            />
          ))}
        </div>
      </CollapsiblePanel>
      {adding ? (
        <ClubAddAgentDialog environmentId={environmentId} onClose={() => setAdding(false)} />
      ) : null}
      {editing !== null ? (
        <ClubAgentEditor
          key={editing.id}
          environmentId={environmentId}
          editing={editing}
          settings={settings}
          providers={providers}
          disabled={saving || !canWrite}
          onClose={() => {
            if (!saving) setEditing(null);
          }}
          onSave={save}
        />
      ) : null}
    </Collapsible>
  );
}

function ClubAgentRow({
  environmentId,
  saved: { id, agent },
  settings,
  providers,
  canWrite,
  settingsReady,
  onEdit,
  onUnbind,
}: {
  readonly environmentId: EnvironmentId;
  readonly saved: SavedAgent;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly canWrite: boolean;
  readonly settingsReady: boolean;
  readonly onEdit: () => void;
  readonly onUnbind: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const createThread = useOrchestrationCommand(threadEnvironment.create);
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const connection = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const scratchWorkspaceRoot = scratchWorkspaceRootFor(environmentId);
  const supportsNoProject = scratchWorkspaceRoot !== null;
  const allProjects = useProjects();
  const threads = useThreadShells();
  const project = findClubAgentProject(
    allProjects,
    environmentId,
    agent.defaultProjectId,
    scratchWorkspaceRoot,
  );
  const isNoProject = agent.defaultProjectId === null;
  const hasWorkspace = clubAgentHasWorkspace(agent, supportsNoProject);
  const entries = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(providers),
    settings,
    agent.defaultProjectId,
  );
  const entry = entries.find(
    (candidate) => candidate.instanceId === agent.modelSelection?.instanceId,
  );
  const reason =
    connection.phase !== "connected"
      ? connection.lastFailure?.reason === "authentication"
        ? gt("Machine authorization expired")
        : connection.phase === "connecting" || connection.phase === "backoff"
          ? gt("Connecting to machine…")
          : gt("Machine not connected")
      : !settingsReady
        ? gt("Loading settings…")
        : !canOperate
          ? gt("No permission to run")
          : !hasWorkspace
            ? isNoProject && !supportsNoProject
              ? gt("This machine doesn't support agents without a project")
              : gt("Finish setup first")
            : !isNoProject && !project
              ? gt("Project unavailable")
              : !agent.modelSelection
                ? gt("No runtime bound")
                : !entry
                  ? gt("Runtime removed")
                  : !entry.enabled
                    ? gt("Runtime disabled")
                    : entry.snapshot.auth.status === "unauthenticated"
                      ? gt("Runtime needs sign-in")
                      : !entry.installed || !entry.isAvailable || entry.status !== "ready"
                        ? gt("Runtime unavailable")
                        : null;
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const pendingCreate = useRef<{
    readonly binding: string;
    readonly request: Parameters<typeof createThread>[0];
  } | null>(null);
  const start = async () => {
    const selection = agent.modelSelection;
    if (startingRef.current || reason !== null || !selection || (!isNoProject && !project)) return;
    startingRef.current = true;
    setStarting(true);
    await (async () => {
      const canonicalThreadId = ThreadId.make(id);
      const canonical = threads.find(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.id === canonicalThreadId &&
          thread.deletedAt === null,
      );
      const existing =
        canonical &&
        canonical.club?.kind === "dm" &&
        canonical.club.agentId === id &&
        canonical.archivedAt === null &&
        canonical.modelSelection.instanceId === selection.instanceId
          ? canonical
          : threads
              .filter(
                (thread) =>
                  thread.environmentId === environmentId &&
                  thread.club?.kind === "dm" &&
                  thread.club.agentId === id &&
                  thread.deletedAt === null &&
                  thread.archivedAt === null &&
                  thread.modelSelection.instanceId === selection.instanceId,
              )
              .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
      if (existing) {
        if (pendingCreate.current?.request.input.threadId === existing.id)
          pendingCreate.current = null;
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, existing.id)),
        });
        return;
      }
      let targetProjectId = project?.id ?? null;
      if (targetProjectId === null) {
        const scratchProject = await openScratchProject(
          environmentId,
          gt("Couldn't open the agent chat without a project"),
        );
        if (!scratchProject) return;
        targetProjectId = scratchProject.id;
      }
      const binding = JSON.stringify([environmentId, id, targetProjectId, selection.instanceId]);
      let pending = pendingCreate.current;
      if (pending === null || pending.binding !== binding) {
        pending = {
          binding,
          request: {
            environmentId,
            input: {
              commandId: CommandId.make(randomUUID()),
              threadId: canonical ? newThreadId() : canonicalThreadId,
              projectId: targetProjectId,
              title: agent.name,
              modelSelection: selection,
              runtimeMode: DEFAULT_RUNTIME_MODE,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              club: { kind: "dm", agentId: id },
            },
          },
        };
        pendingCreate.current = pending;
      }
      const result = await createThread(pending.request);
      if (result._tag !== "Success") return;
      const threadRef = scopeThreadRef(environmentId, pending.request.input.threadId);
      if (await waitForThreadShell(threadRef)) {
        if (pendingCreate.current === pending) pendingCreate.current = null;
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        });
      }
    })().finally(() => {
      startingRef.current = false;
      setStarting(false);
    });
  };
  return (
    <SettingsRow
      data-club-agent-id={id}
      title={agent.name}
      description={[
        project?.title ?? (isNoProject ? CLUB_AGENT_NO_PROJECT_LABEL : gt("Project unavailable")),
        entry?.displayName,
        agent.modelSelection?.model,
      ]
        .filter(Boolean)
        .join(" · ")}
      status={reason}
      control={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={reason !== null || starting}
            aria-busy={starting}
            onClick={() => void start()}
          >
            <T>Conversation</T>
          </Button>
          {canWrite ? (
            <>
              <Button size="xs" variant="ghost-muted" onClick={onEdit}>
                {agent.modelSelection
                  ? gt("Edit")
                  : gt("Bind", { $context: "bind a runtime to an agent" })}
              </Button>
              {agent.modelSelection ? (
                <Button size="xs" variant="ghost-muted" onClick={onUnbind}>
                  <T>Unbind</T>
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      }
    />
  );
}

function ClubAgentEditor({
  environmentId,
  editing,
  settings,
  providers,
  disabled,
  onClose,
  onSave,
}: {
  readonly environmentId: EnvironmentId;
  readonly editing: SavedAgent;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly disabled: boolean;
  readonly onClose: () => void;
  readonly onSave: (id: string, agent: ClubAgent) => void;
}) {
  const gt = useGT();
  const { id, agent: existing } = editing;
  const [name, setName] = useState(existing.name);
  const [projectId, setProjectId] = useState<ProjectId | null>(existing.defaultProjectId);
  const [selection, setSelection] = useState<ModelSelection | null>(existing.modelSelection);
  const { scratchWorkspaceRootFor } = useScratchProject();
  const scratchWorkspaceRoot = scratchWorkspaceRootFor(environmentId);
  const projects = filterSelectableClubProjects(useProjects(), environmentId, scratchWorkspaceRoot);
  const selectedProject = projectId
    ? projects.find((project) => project.id === projectId)
    : undefined;
  const entries = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(providers),
    settings,
    projectId,
  );
  const options = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const firstEntry = entries.find(
    (entry) => entry.enabled && entry.status === "ready" && entry.isAvailable,
  );
  const pickerSelection =
    selection ?? (firstEntry ? createModelSelection(firstEntry.instanceId, "") : null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Edit agent</T>
          </DialogTitle>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!disabled && name.trim())
              onSave(id, {
                name: name.trim(),
                description: existing.description,
                defaultProjectId: projectId,
                modelSelection: selection,
              });
          }}
        >
          <DialogPanel>
            <label className="grid gap-2 text-sm font-medium">
              <T>Name</T>
              <Input
                value={name}
                disabled={disabled}
                required
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <div className="grid gap-2 text-sm">
              <span className="font-medium">
                <T>Default project</T>
              </span>
              <Select
                value={projectId ?? ""}
                disabled={disabled}
                onValueChange={(value) => setProjectId(value ? ProjectId.make(value) : null)}
              >
                <SelectTrigger aria-label={gt("Default project")}>
                  <SelectValue placeholder={gt("Select a project")}>
                    {projectId === null ? (
                      <span className="inline-flex items-center gap-2">
                        <MessageSquareDashedIcon
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span>{CLUB_AGENT_NO_PROJECT_LABEL}</span>
                      </span>
                    ) : (
                      (selectedProject?.title ?? gt("Project unavailable"))
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="">
                    <span className="inline-flex items-center gap-2">
                      <MessageSquareDashedIcon
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span>{CLUB_AGENT_NO_PROJECT_LABEL}</span>
                    </span>
                  </SelectItem>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="grid gap-2 text-sm">
              <span className="font-medium">
                <T>Runtime and model</T>
              </span>
              {pickerSelection ? (
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={pickerSelection.instanceId}
                  model={pickerSelection.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={options}
                  disabled={disabled}
                  triggerAriaLabel={gt("Runtime and model")}
                  {...(selection === null
                    ? { triggerLabel: gt("Choose a runtime and model") }
                    : {})}
                  onInstanceModelChange={(instanceId, model) =>
                    setSelection(createModelSelection(instanceId, model))
                  }
                />
              ) : (
                <span className="text-muted-foreground">
                  <T>Set up a runtime first</T>
                </span>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" type="button" disabled={disabled} onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={disabled || !name.trim()} aria-busy={disabled}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
