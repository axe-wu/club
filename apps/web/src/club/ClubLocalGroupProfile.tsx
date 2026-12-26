import * as Cause from "effect/Cause";
import { resolveLocalGroupAvatarMembers } from "@t3tools/client-runtime/club-local-group";
import { clubMemberIdentifier } from "@t3tools/client-runtime/club-member-identifier";
import {
  AuthOrchestrationOperateScope,
  localGroupRequestId,
  type ClubAgent,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  CheckIcon,
  GlobeIcon,
  ListChecksIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  UserPlusIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Input } from "../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Switch } from "../components/ui/switch";
import { toastManager } from "../components/ui/toast";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { m } from "../i18n/messages";
import { cn } from "../lib/utils";
import { useQuietThreadShell, useServerConfigs } from "../state/entities";
import { useDebouncedValue } from "../state/queries";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { ClubAvatar, ClubGroupAvatar } from "./ClubAvatar";
import { formatClubHubError } from "./ClubGroupMemberPicker";
import { ClubTaskList } from "./ClubTaskList";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import {
  createClubHubRoom,
  searchClubHubUsers,
  useClubHubOffline,
  useClubHubState,
} from "./clubHubStore";
import {
  addLocalGroupMember,
  bindLocalGroupHubRoom,
  buildHubUpgradeMembers,
  executeLocalGroupToHubTransition,
  localGroupMergedHubRoomId,
  normalizeLocalGroupMemberIds,
  removeLocalGroupMember,
  type HubUpgradeMember,
  type LocalClubGroupBinding,
} from "./clubLocalGroup.logic";
import { exitClubZoomMode, useClubZoomMode } from "./clubZoomMode";

type LocalGroupProfileTab = "tasks" | "members";

const LOCAL_GROUP_PROFILE_TABS = [
  { id: "members", label: msg("Members"), Icon: UsersIcon },
  { id: "tasks", label: msg("Tasks"), Icon: ListChecksIcon },
] as const;

interface ColleagueCandidate {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly identifier: string;
}

export function ClubLocalGroupProfile({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const layout = useClubWorkspaceLayout();
  const thread = useQuietThreadShell(threadRef);
  const serverConfigs = useServerConfigs();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const hubState = useClubHubState();
  const hubOffline = useClubHubOffline();
  const zoomMode = useClubZoomMode();
  const [tab, setTab] = useState<LocalGroupProfileTab>("members");
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleBusy, setTitleBusy] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);

  if (!thread || thread.club?.kind !== "group") {
    return (
      <div className="club-agent-profile flex h-full min-h-0 flex-col items-center justify-center p-5 text-sm text-muted-foreground">
        {gt("Loading group profile…")}
      </div>
    );
  }

  const club = thread.club;
  const mergedHubRoomId = localGroupMergedHubRoomId(club);
  const isReadOnlyMerged = mergedHubRoomId !== null;
  const canEditGroup = canOperate && !isReadOnlyMerged;
  const clubAgents = serverConfigs.get(threadRef.environmentId)?.settings.clubAgents ?? {};
  const memberEntries = resolveLocalGroupAvatarMembers(club, clubAgents) ?? [];
  const hubConnected = !hubOffline && hubState.status === "connected" && hubState.userId !== null;

  const startRename = () => {
    setTitleDraft(thread.title);
    setTitleError(null);
    setEditingTitle(true);
  };

  const saveTitle = async () => {
    const trimmed = titleDraft.trim();
    if (!trimmed || titleBusy) return;
    if (trimmed === thread.title) {
      setEditingTitle(false);
      return;
    }
    setTitleBusy(true);
    setTitleError(null);
    const result = await updateMetadata({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, title: trimmed },
    });
    setTitleBusy(false);
    if (result._tag !== "Success") {
      setTitleError(
        formatClubHubError(Cause.squash(result.cause), m(msg("Couldn't rename the group"))),
      );
      return;
    }
    setEditingTitle(false);
  };

  return (
    <div
      data-club-local-group-profile={threadRef.threadId}
      className="club-agent-profile flex h-full min-h-0 flex-col"
    >
      <header className="relative flex shrink-0 flex-col items-center gap-2 p-5">
        {canEditGroup ? (
          <div data-club-agent-menu="" className="absolute right-3 top-3">
            <Menu>
              <MenuTrigger
                render={<Button variant="ghost" size="icon-sm" aria-label={gt("Group menu")} />}
              >
                <MoreHorizontalIcon className="size-4" />
              </MenuTrigger>
              <MenuPopup>
                <MenuItem onClick={() => setTab("members")}>{gt("Manage members")}</MenuItem>
                <MenuItem onClick={startRename}>{gt("Rename group")}</MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        ) : null}

        <ClubGroupAvatar members={memberEntries} size={64} borderRadius={12} />

        {editingTitle ? (
          <form
            className="flex w-full max-w-60 items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void saveTitle();
            }}
          >
            <Input
              autoFocus
              maxLength={128}
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.currentTarget.value)}
              aria-label={gt("Group name")}
              size="sm"
            />
            <Button
              type="submit"
              size="icon-xs"
              variant="secondary"
              disabled={titleBusy || !titleDraft.trim()}
              aria-label={gt("Save")}
            >
              <CheckIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={titleBusy}
              onClick={() => setEditingTitle(false)}
              aria-label={gt("Cancel")}
            >
              <XIcon className="size-3.5" />
            </Button>
          </form>
        ) : (
          <div className="flex max-w-full items-center gap-1">
            <h2 className="truncate text-base font-medium text-foreground">{thread.title}</h2>
            {canEditGroup ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                onClick={startRename}
                aria-label={gt("Rename group")}
              >
                <PencilIcon className="size-3 text-muted-foreground" />
              </Button>
            ) : null}
          </div>
        )}

        {titleError ? (
          <p role="alert" className="text-xs text-destructive">
            {titleError}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <Badge variant="outline" size="sm">
            {gt("Group chat")}
          </Badge>
          <span>
            {gt("{agents, plural, one {{agents} Agent} other {{agents} Agents}}", {
              agents: memberEntries.length,
            })}
          </span>
        </div>

        {mergedHubRoomId ? (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => layout?.openGroup(mergedHubRoomId)}
          >
            {gt("Back to group chat")}
          </Button>
        ) : null}
      </header>

      <div data-club-content-toolbar="" className="flex shrink-0 items-center gap-1">
        <ToggleGroup
          className="w-full"
          size="workspace"
          variant="workspace"
          value={[tab]}
          role="tablist"
          aria-label={gt("Group profile")}
        >
          {LOCAL_GROUP_PROFILE_TABS.map(({ id, label, Icon }) => (
            <Toggle
              key={id}
              className="min-w-0 flex-1"
              value={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="club-profile-tab-label">{messages(label)}</span>
            </Toggle>
          ))}
        </ToggleGroup>
      </div>

      {tab === "tasks" ? (
        <ClubTaskList sourceRef={threadRef} />
      ) : (
        <LocalGroupMembersPanel
          threadRef={threadRef}
          groupTitle={thread.title}
          club={club}
          clubAgents={clubAgents}
          canOperate={canEditGroup}
          hubConnected={hubConnected && !isReadOnlyMerged}
          hubUserId={hubState.userId}
          zoomEnabled={zoomMode.enabled}
          onUpgraded={(roomId) => {
            if (zoomMode.enabled) {
              exitClubZoomMode();
            }
            layout?.openGroup(roomId);
          }}
        />
      )}
    </div>
  );
}

function LocalGroupMembersPanel({
  threadRef,
  groupTitle,
  club,
  clubAgents,
  canOperate,
  hubConnected,
  hubUserId,
  zoomEnabled,
  onUpgraded,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly groupTitle: string;
  readonly club: LocalClubGroupBinding;
  readonly clubAgents: Readonly<Record<string, ClubAgent>>;
  readonly canOperate: boolean;
  readonly hubConnected: boolean;
  readonly hubUserId: string | null;
  readonly zoomEnabled: boolean;
  readonly onUpgraded: (roomId: string) => void;
}) {
  const gt = useGT();
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [addingAgent, setAddingAgent] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);

  const memberIds = normalizeLocalGroupMemberIds(club.agentId, club.memberAgentIds);
  const memberSet = new Set(memberIds);
  const addableAgents = Object.entries(clubAgents)
    .filter(([id, agent]) => !memberSet.has(id) && agent.modelSelection != null)
    .toSorted((a, b) => a[1].name.localeCompare(b[1].name, "zh-CN"));

  const applyClubUpdate = async (nextClub: LocalClubGroupBinding | null, targetId: string) => {
    if (!nextClub || !canOperate || busyId !== null) return;
    setBusyId(targetId);
    setMemberError(null);
    const result = await updateMetadata({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        club: nextClub,
        expectedGroupMembers: club.memberAgentIds,
      },
    });
    setBusyId(null);
    if (result._tag !== "Success") {
      setMemberError(
        formatClubHubError(Cause.squash(result.cause), m(msg("Couldn't update group members"))),
      );
    }
  };

  return (
    <section
      className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4"
      aria-label={gt("Group members")}
    >
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            {gt("Agents ({count})", { count: memberIds.length })}
          </h3>
          {canOperate && addableAgents.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant={addingAgent ? "secondary" : "surface"}
              onClick={() => setAddingAgent((open) => !open)}
            >
              {addingAgent ? null : <PlusIcon className="size-3" />}
              {addingAgent ? gt("Done") : gt("Add Agent")}
            </Button>
          ) : null}
        </div>

        {addingAgent && canOperate && addableAgents.length > 0 ? (
          <div className="space-y-1 rounded-lg border border-border/70 bg-muted/35 p-2">
            {addableAgents.map(([id, agent]) => (
              <div key={id} className="flex items-center gap-2 rounded-sm px-1.5 py-1 text-sm">
                <ClubAvatar avatarId={id} name={agent.name} avatarUrl={agent.avatarUrl} size={22} />
                <span className="min-w-0 flex-1 truncate text-foreground">{agent.name}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busyId !== null}
                  onClick={() => void applyClubUpdate(addLocalGroupMember(club, id), id)}
                >
                  {gt("Add")}
                </Button>
              </div>
            ))}
          </div>
        ) : null}

        <ul className="m-0 list-none space-y-1 p-0">
          {memberIds.map((id) => {
            const agent = clubAgents[id];
            const isPrimary = id === club.agentId;
            return (
              <li
                key={id}
                data-local-group-member={id}
                className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm"
              >
                <ClubAvatar
                  avatarId={id}
                  name={agent?.name ?? id}
                  avatarUrl={agent?.avatarUrl}
                  size={26}
                />
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate font-medium text-foreground">{agent?.name ?? id}</span>
                  {isPrimary ? (
                    <Badge variant="outline" size="sm">
                      {gt("Lead")}
                    </Badge>
                  ) : null}
                </div>
                {canOperate && !isPrimary ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busyId !== null}
                    onClick={() => void applyClubUpdate(removeLocalGroupMember(club, id), id)}
                    aria-label={gt("Remove {name}", { name: agent?.name ?? id })}
                  >
                    {gt("Remove")}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>

        {memberError ? (
          <p role="alert" className="text-xs text-destructive">
            {memberError}
          </p>
        ) : null}
      </div>

      {hubConnected ? (
        <InviteColleaguesSection
          threadRef={threadRef}
          groupTitle={groupTitle}
          club={club}
          localMemberAgentIds={memberIds}
          hubUserId={hubUserId}
          zoomEnabled={zoomEnabled}
          onMerged={onUpgraded}
        />
      ) : null}
    </section>
  );
}

function InviteColleaguesSection({
  threadRef,
  groupTitle,
  club,
  localMemberAgentIds,
  hubUserId,
  zoomEnabled,
  onMerged,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly groupTitle: string;
  readonly club: LocalClubGroupBinding;
  readonly localMemberAgentIds: ReadonlyArray<string>;
  readonly hubUserId: string | null;
  readonly zoomEnabled: boolean;
  readonly onMerged: (roomId: string) => void;
}) {
  const gt = useGT();
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query.normalize("NFKC").trim(), 180);
  const [directory, setDirectory] = useState<{
    readonly key: string;
    readonly items: ReadonlyArray<ColleagueCandidate>;
    readonly error: string;
  }>({ key: "", items: [], error: "" });
  const [selectedPeople, setSelectedPeople] = useState<ColleagueCandidate[]>([]);
  const [makePublic, setMakePublic] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const searchKey = expanded ? `${hubUserId ?? ""}:${debouncedQuery}` : "";
  const selectedIds = new Set(selectedPeople.map((person) => person.id));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 仅在已连 Hub 且展开邀请面板时按关键词查询可邀请同事。
  useEffect(() => {
    if (!searchKey) return;
    let cancelled = false;
    void searchClubHubUsers({ q: debouncedQuery, limit: 24 })
      .then((users) => {
        if (cancelled) return;
        const items = users
          .filter((user) => user.id !== hubUserId)
          .map((user) => ({
            id: user.id,
            name: user.name,
            avatarUrl: user.avatarUrl,
            identifier: clubMemberIdentifier(user)?.value ?? "",
          }));
        setDirectory({ key: searchKey, items, error: "" });
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setDirectory({
          key: searchKey,
          items: [],
          error: formatClubHubError(reason, m(msg("Couldn't load members"))),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [searchKey, debouncedQuery, hubUserId]);

  const searching = searchKey !== "" && directory.key !== searchKey;
  const results = directory.key === searchKey ? directory.items : [];
  const canSubmit = selectedPeople.length > 0 || makePublic;

  const togglePerson = (person: ColleagueCandidate, checked: boolean) => {
    if (checked) {
      if (!selectedIds.has(person.id)) setSelectedPeople((current) => [...current, person]);
    } else {
      setSelectedPeople((current) => current.filter((item) => item.id !== person.id));
    }
  };

  const runInvite = async () => {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    const visibility = makePublic ? ("public" as const) : ("private" as const);
    const extraMembers: HubUpgradeMember[] = selectedPeople.map((person) => ({
      actorKind: "user",
      actorId: person.id,
    }));
    const members = buildHubUpgradeMembers(localMemberAgentIds, extraMembers);
    const outcome = await executeLocalGroupToHubTransition({
      createHubRoom: () =>
        createClubHubRoom({
          kind: "group",
          name: groupTitle,
          visibility,
          ...(members.length > 0 ? { members } : {}),
          localGroup: true,
          requestId: localGroupRequestId(threadRef.threadId),
        }),
      bindLocalGroup: async (roomId) => {
        const bindResult = await updateMetadata({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            club: bindLocalGroupHubRoom(club, roomId),
            expectedGroupMembers: club.memberAgentIds,
          },
        });
        if (bindResult._tag === "Success") return { ok: true };
        return {
          ok: false,
          error: formatClubHubError(
            Cause.squash(bindResult.cause),
            m(msg("Couldn't link the group history")),
          ),
        };
      },
      formatCreateError: (reason) =>
        formatClubHubError(reason, m(msg("Couldn't add members to the group"))),
    });
    setSubmitting(false);
    if (outcome.kind === "create-failed") {
      setSubmitError(outcome.error);
      return;
    }

    if (outcome.kind === "bind-failed") {
      toastManager.add({
        type: "warning",
        title: gt("Members added, but couldn't link earlier history yet"),
        description: gt("{reason}. Try again to finish linking without creating another group.", {
          reason: outcome.bindError,
        }),
      });
      setSubmitError(outcome.bindError);
      return;
    }
    setConfirmOpen(false);
    setExpanded(false);
    setSelectedPeople([]);
    setMakePublic(false);
    onMerged(outcome.roomId);
  };

  return (
    <div className="space-y-2.5 border-t border-border/70 pt-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{gt("Colleagues")}</span>
        <Button
          type="button"
          size="xs"
          variant={expanded ? "secondary" : "surface"}
          onClick={() => {
            setExpanded((open) => !open);
            setSubmitError(null);
          }}
        >
          <UserPlusIcon className="size-3" />
          {expanded ? gt("Collapse") : gt("Invite colleagues")}
        </Button>
      </div>

      {expanded ? (
        <div
          data-club-local-group-upgrade=""
          className="space-y-2.5 rounded-lg border border-border/70 bg-muted/30 p-3"
        >
          <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-input bg-background px-2 py-1">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            {selectedPeople.map((person) => (
              <span
                key={person.id}
                className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-xs text-foreground"
              >
                <span className="max-w-28 truncate">{person.name}</span>
                <button
                  type="button"
                  onClick={() => togglePerson(person, false)}
                  aria-label={gt("Remove {name}", { name: person.name })}
                  className="cursor-pointer text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ))}
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={gt("Search colleagues")}
              aria-label={gt("Search colleagues")}
              className="min-w-24 flex-1 bg-transparent py-0.5 text-xs outline-none placeholder:text-muted-foreground"
            />
          </div>

          <div className="max-h-36 overflow-y-auto rounded-md border border-border/60 bg-background/60 p-1">
            {searching ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">{gt("Searching…")}</p>
            ) : directory.error ? (
              <p role="alert" className="px-2 py-2 text-xs text-destructive">
                {directory.error}
              </p>
            ) : results.length > 0 ? (
              results.map((person) => (
                <label
                  key={person.id}
                  className="flex h-8 cursor-pointer items-center gap-2 rounded-sm px-1.5 text-xs hover:bg-muted"
                >
                  <ClubAvatar
                    avatarId={person.id}
                    name={person.name}
                    avatarUrl={person.avatarUrl}
                    size={20}
                  />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {person.name}
                  </span>
                  {person.identifier ? (
                    <span className="truncate text-2xs text-muted-foreground">
                      {person.identifier}
                    </span>
                  ) : null}
                  <Checkbox
                    checked={selectedIds.has(person.id)}
                    onCheckedChange={(checked) => togglePerson(person, checked === true)}
                  />
                </label>
              ))
            ) : (
              <p className="px-2 py-2 text-xs text-muted-foreground">{gt("No matching members")}</p>
            )}
          </div>

          <div
            onClick={(event) => {
              if ((event.target as HTMLElement).closest('[role="switch"]')) return;
              setMakePublic((value) => !value);
            }}
            className="flex cursor-pointer items-center justify-between gap-2 rounded-md bg-muted/60 px-2.5 py-1.5"
          >
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <GlobeIcon
                className={cn("size-3.5", makePublic ? "text-primary" : "text-muted-foreground")}
                aria-hidden="true"
              />
              {gt("Public group")}
            </span>
            <Switch
              checked={makePublic}
              aria-label={gt("Public group")}
              onCheckedChange={setMakePublic}
            />
          </div>

          {submitError ? (
            <p role="alert" className="text-xs text-destructive">
              {submitError}
            </p>
          ) : null}

          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              disabled={!canSubmit || submitting}
              onClick={() => {
                setSubmitError(null);
                if (zoomEnabled) {
                  setConfirmOpen(true);
                } else {
                  void runInvite();
                }
              }}
            >
              {submitting
                ? gt("Adding…")
                : selectedPeople.length > 0
                  ? gt("Add members")
                  : gt("Make public")}
            </Button>
          </div>
        </div>
      ) : null}

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!submitting) setConfirmOpen(open);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt("Exit Zoom focus mode?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt(
                "Inviting colleagues or making this group public will exit Zoom focus mode. Earlier messages stay private on this device and won't be shared with new members.",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {submitError ? (
            <p role="alert" className="px-6 text-sm text-destructive">
              {submitError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={submitting} />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button type="button" disabled={submitting} onClick={() => void runInvite()}>
              {submitting ? gt("Adding…") : gt("Continue")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
