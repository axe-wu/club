import { clubNameMatcher } from "@t3tools/client-runtime/club-hub-mentions";
import { useClubZoomMode } from "./clubZoomMode";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  AuthSettingsWriteScope,
  type ClubAgent,
  type EnvironmentId,
  type HubAgent,
  type HubCreateRoomInput,
  type HubUser,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { clubMemberIdentifier } from "@t3tools/client-runtime/club-member-identifier";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  BotIcon,
  ListIcon,
  MessageSquareIcon,
  PlusIcon,
  ServerIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { Button } from "../components/ui/button";
import { useSidebar } from "../components/ui/sidebar";
import { m } from "../i18n/messages";
import { useQuietThreadShells, useServerConfigs } from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  useEnvironments,
} from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";
import { ClubAvatar } from "./ClubAvatar";
import { ClubMemberAgentProfile } from "./ClubAgentProfile";
import { clubAgentHasWorkspace } from "./clubAgentWorkspace";
import { ClubAddAgentDialog } from "./ClubConversationDialogs";
import { formatClubHubError } from "./ClubGroupMemberPicker";
import { resolveClubMembersDirectoryView } from "./clubMembersDirectory.logic";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import {
  createClubHubRoom,
  searchClubHubAgents,
  searchClubHubUsers,
  useClubHubHasSession,
  useClubHubOffline,
  useClubHubState,
} from "./clubHubStore";
import { useOpenClubAgentDm } from "./useOpenClubAgentDm";

interface LocalAgentEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly agent: ClubAgent;
  readonly status: "working" | "ready" | undefined;
  readonly connected: boolean;
  readonly detail: string;
  readonly provider: ServerProvider | undefined;
  readonly environmentLabel: string | undefined;
  readonly dmThreadId: ThreadId | null;
}

const DIRECTORY_LIMIT = 80;
let cachedInitialDirectory: {
  readonly key: string;
  readonly items: readonly HubUser[];
} | null = null;

function setCachedInitialDirectory(
  next: { readonly key: string; readonly items: readonly HubUser[] } | null,
) {
  cachedInitialDirectory = next;
}

function useLocalAgentEntries() {
  const gt = useGT();
  const configs = useServerConfigs();
  const threads = useQuietThreadShells();
  const providers = useEnvironmentProviders();
  const connected = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const owned = useEnvironmentsWithScope(
    [...configs.keys()].map((environmentId) => ({ environmentId })),
    AuthSettingsWriteScope,
  );

  const workingAgents = new Set(
    threads.flatMap((thread) =>
      thread.club?.agentId && !thread.deletedAt && threadRuntimeIsActive(thread.runtime)
        ? [`${thread.environmentId}:${thread.club.agentId}`]
        : [],
    ),
  );

  const dmThreadIds = new Map<string, ThreadId>();
  for (const thread of threads) {
    if (thread.club?.kind !== "dm" || thread.deletedAt || thread.linkOrigin !== null) continue;
    const key = `${thread.environmentId}:${thread.club.agentId}`;
    // 与 useOpenClubAgentDm 一致：优先 threadId 等于 agentId 的规范私聊。
    if (!dmThreadIds.has(key) || thread.id === thread.club.agentId) {
      dmThreadIds.set(key, thread.id);
    }
  }

  const entries: LocalAgentEntry[] = [];
  for (const [environmentId, config] of configs) {
    if (!owned.has(environmentId)) continue;
    const environmentConnected = connected.includes(environmentId);
    const environmentLabel = environments.find(
      (environment) => environment.environmentId === environmentId,
    )?.label;
    for (const [agentId, agent] of Object.entries(config.settings.clubAgents)) {
      const key = `${environmentId}:${agentId}`;
      const provider = providers
        .get(environmentId)
        ?.find((candidate) => candidate.instanceId === agent.modelSelection?.instanceId);
      const ready =
        agent.modelSelection !== null &&
        clubAgentHasWorkspace(agent, Boolean(config.scratchWorkspaceRoot)) &&
        provider?.status === "ready" &&
        provider.enabled &&
        provider.installed &&
        provider.auth.status !== "unauthenticated" &&
        provider.availability !== "unavailable";
      const status = environmentConnected
        ? workingAgents.has(key)
          ? "working"
          : ready
            ? "ready"
            : undefined
        : undefined;
      const detail =
        agent.description?.trim() ||
        (status === "working"
          ? gt("Running")
          : status === "ready"
            ? gt("Available")
            : gt("Not configured"));
      entries.push({
        key,
        environmentId,
        agentId,
        agent,
        status,
        connected: environmentConnected,
        detail,
        provider,
        environmentLabel,
        dmThreadId: dmThreadIds.get(key) ?? null,
      });
    }
  }
  return entries;
}

export function ClubMembersList({ query }: { readonly query: string }) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const allLocalAgents = useLocalAgentEntries();
  const openAgentDm = useOpenClubAgentDm();
  const hubState = useClubHubState();
  const hubOffline = useClubHubOffline();
  const openingRef = useRef(false);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState(query.trim());
  const initialView = resolveClubMembersDirectoryView({
    hubState,
    debouncedQuery,
    directory: { key: "", items: [], error: "" },
    cachedInitialDirectory,
  });
  const [directory, setDirectory] = useState<{
    readonly key: string;
    readonly items: readonly HubUser[];
    readonly error: string;
    readonly fresh: boolean;
  }>(() =>
    initialView.hasCachedPeople
      ? { key: initialView.initialCacheKey, items: initialView.people, error: "", fresh: false }
      : { key: "", items: [], error: "", fresh: false },
  );
  const [colleagueAgentsState, setColleagueAgentsState] = useState<{
    readonly key: string;
    readonly items: readonly HubAgent[];
  }>({ key: "", items: [] });
  const hubSessionKey = hubState.url && hubState.userId ? `${hubState.url}:${hubState.userId}` : "";
  const [lastSessionKey, setLastSessionKey] = useState(hubSessionKey);
  if (lastSessionKey !== hubSessionKey) {
    setLastSessionKey(hubSessionKey);
    if (hubSessionKey === "") {
      setDirectory({ key: "", items: [], error: "", fresh: false });
    }
  }
  const hubAvailable = !hubOffline && hubState.userId !== null;
  const {
    hubConnected,
    initialCacheKey,
    requestKey,
    hasCachedPeople,
    loadingPeople: viewLoadingPeople,
    people: viewPeople,
    peopleError,
  } = resolveClubMembersDirectoryView({
    hubState,
    debouncedQuery,
    directory,
    cachedInitialDirectory,
  });
  const sameAccountDirectory = initialCacheKey !== "" && directory.key.startsWith(initialCacheKey);
  const loadingPeople =
    viewLoadingPeople || (hubAvailable && !hasCachedPeople && directory.key !== requestKey);
  const people = hasCachedPeople
    ? viewPeople
    : hubAvailable && sameAccountDirectory
      ? directory.items
      : [];
  const showInitialSkeleton = loadingPeople && people.length === 0;
  const directoryFresh = requestKey !== "" && directory.key === requestKey && directory.fresh;

  const trimmedQuery = query.trim();
  const needle = trimmedQuery.toLowerCase();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 成员搜索防抖，避免每次按键请求 Hub。
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(trimmedQuery), 150);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 拉取团队成员目录；同账号瞬断重连时保留已加载缓存不重复打爆接口，登出后清空模块缓存。
  useEffect(() => {
    if (!hubSessionKey) {
      setCachedInitialDirectory(null);
      return;
    }
    if (!hubConnected || !requestKey || directoryFresh) return;
    let cancelled = false;
    void Promise.all([
      searchClubHubUsers({ q: debouncedQuery, limit: DIRECTORY_LIMIT }),
      searchClubHubAgents({ q: debouncedQuery, limit: DIRECTORY_LIMIT }).then(
        (agents) => ({ ok: true as const, agents }),
        () => ({ ok: false as const }),
      ),
    ])
      .then(([users, agentsResult]) => {
        if (cancelled) return;
        const items = users.filter((user) => user.id !== hubState.userId);
        if (debouncedQuery === "") {
          setCachedInitialDirectory({ key: requestKey, items });
        }
        setDirectory({
          key: requestKey,
          items,
          error: "",
          fresh: true,
        });
        if (agentsResult.ok) {
          setColleagueAgentsState({
            key: requestKey,
            items: agentsResult.agents.filter(
              (agent) => agent.ownerUserId !== hubState.userId && agent.mentionable,
            ),
          });
        }
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setDirectory((previous) =>
          previous.key === requestKey && previous.items.length > 0
            ? previous
            : {
                key: requestKey,
                items: [],
                error: formatClubHubError(reason, m(msg("Couldn't load team members"))),
                fresh: false,
              },
        );
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, directoryFresh, hubConnected, hubSessionKey, hubState.userId, requestKey]);

  const matchesName = clubNameMatcher(needle);
  const localAgents = needle
    ? allLocalAgents.filter(
        (entry) => matchesName(entry.agent.name) || entry.detail.toLowerCase().includes(needle),
      )
    : allLocalAgents;
  const selectedMember = layout?.selectedMember ?? null;

  const openAgent = (entry: LocalAgentEntry) => {
    if (openingRef.current) return;
    openingRef.current = true;
    setActionError("");
    setOpeningKey(`agent:${entry.key}`);
    void openAgentDm(entry.environmentId, entry.agentId, entry.agent, {
      resumeSetup: true,
      onOpen: () => {
        layout?.closeGroup();
        layout?.setNavigationMode("messages");
        layout?.clearSelectedTask();
        layout?.setTaskSourceRef(null);
        layout?.setTaskMaximized(false);
      },
    }).finally(() => {
      openingRef.current = false;
      setOpeningKey(null);
    });
  };

  const openDm = (
    key: string,
    input: Extract<HubCreateRoomInput, { kind: "dm_human" | "dm_agent" }>,
  ) => {
    if (openingRef.current) return;
    openingRef.current = true;
    setActionError("");
    setOpeningKey(key);
    void createClubHubRoom(input)
      .then((room) => {
        layout?.openGroup(room.id);
      })
      .catch((reason: unknown) => {
        setActionError(formatClubHubError(reason, gt("Couldn't open the DM")));
      })
      .finally(() => {
        openingRef.current = false;
        setOpeningKey(null);
      });
  };

  const colleagueAgents =
    hubAvailable && colleagueAgentsState.key === requestKey ? colleagueAgentsState.items : [];
  const peopleById = new Map(
    [
      ...(cachedInitialDirectory?.key === initialCacheKey ? cachedInitialDirectory.items : []),
      ...people,
    ].map((user) => [user.id, user]),
  );

  return (
    <div className="club-members-list" data-club-members-list="">
      {actionError ? (
        <p className="club-members-notice club-members-error" role="alert">
          {actionError}
        </p>
      ) : null}

      <section className="club-members-section" aria-label={gt("My Agents")}>
        <div className="club-members-section-header">
          <span>{gt("My Agents")}</span>
          <span className="club-members-count">{localAgents.length}</span>
        </div>
        {localAgents.length > 0 ? (
          <ul className="club-members-rows">
            {localAgents.map((entry) => {
              const rowKey = `agent:${entry.key}`;
              const selected =
                selectedMember?.kind === "agent" &&
                selectedMember.environmentId === entry.environmentId &&
                selectedMember.agentId === entry.agentId;
              return (
                <li key={rowKey}>
                  <button
                    type="button"
                    className="club-member-row"
                    data-club-member-kind="agent"
                    data-selected={selected ? "true" : undefined}
                    aria-current={selected ? "true" : undefined}
                    disabled={openingKey !== null}
                    aria-busy={openingKey === rowKey || undefined}
                    onClick={() =>
                      layout?.selectMember({
                        kind: "agent",
                        environmentId: entry.environmentId,
                        agentId: entry.agentId,
                      })
                    }
                    onDoubleClick={() => openAgent(entry)}
                  >
                    <span className="club-member-avatar" data-avatar-shape="circle">
                      <span className="club-rail-agent-avatar" data-agent-status={entry.status}>
                        <ClubAvatar
                          avatarId={entry.agentId}
                          name={entry.agent.name}
                          avatarUrl={entry.agent.avatarUrl}
                          size={32}
                        />
                      </span>
                    </span>
                    <span className="club-member-text">
                      <span className="club-member-name-line">
                        <span className="club-member-name">{entry.agent.name}</span>
                        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- "Agent" is a Club product term kept in every locale */}
                        <span className="club-member-badge">Agent</span>
                      </span>
                      <span className="club-member-detail">{entry.detail}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="club-members-empty">
            <BotIcon className="size-3.5 shrink-0 opacity-60" />
            <span>{needle ? gt("No matching Agents") : gt("No local Agents yet")}</span>
          </p>
        )}
      </section>

      {colleagueAgents.length > 0 ? (
        <section className="club-members-section" aria-label={gt("Team Agents")}>
          <div className="club-members-section-header">
            <span>{gt("Team Agents")}</span>
            <span className="club-members-count">{colleagueAgents.length}</span>
          </div>
          <ul className="club-members-rows">
            {colleagueAgents.map((agent) => {
              const rowKey = `colleague-agent:${agent.id}`;
              const ownerName = peopleById.get(agent.ownerUserId)?.name;
              return (
                <li key={rowKey}>
                  <button
                    type="button"
                    className="club-member-row"
                    data-club-member-kind="agent"
                    disabled={openingKey !== null}
                    aria-busy={openingKey === rowKey || undefined}
                    onClick={() => openDm(rowKey, { kind: "dm_agent", agentId: agent.id })}
                  >
                    <span className="club-member-avatar" data-avatar-shape="rounded">
                      <ClubAvatar
                        avatarId={agent.id}
                        name={agent.name}
                        avatarUrl={agent.avatarUrl}
                        size={32}
                      />
                    </span>
                    <span className="club-member-text">
                      <span className="club-member-name-line">
                        <span className="club-member-name">{agent.name}</span>
                        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- "Agent" is a Club product term kept in every locale */}
                        <span className="club-member-badge">Agent</span>
                      </span>
                      <span className="club-member-detail">
                        {ownerName
                          ? agent.status === "online"
                            ? gt("{owner}'s Agent · Online", { owner: ownerName })
                            : gt("{owner}'s Agent · Offline", { owner: ownerName })
                          : agent.status === "online"
                            ? gt("Online")
                            : gt("Offline")}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section className="club-members-section" aria-label={gt("Team members")}>
        <div className="club-members-section-header">
          <span>{gt("Team members")}</span>
          {(hubAvailable || hasCachedPeople) && !showInitialSkeleton && !peopleError ? (
            <span className="club-members-count">{people.length}</span>
          ) : null}
        </div>
        {!hubAvailable && !hasCachedPeople ? (
          <p className="club-members-empty">
            <UsersIcon className="size-3.5 shrink-0 opacity-60" />
            <span>{gt("Not connected to the message center")}</span>
          </p>
        ) : showInitialSkeleton ? (
          <div
            className="club-members-skeletons"
            aria-busy="true"
            aria-label={gt("Loading team members")}
          >
            <div className="club-member-skeleton">
              <span className="club-member-skeleton-avatar" />
              <span className="club-member-skeleton-name" />
            </div>
            <div className="club-member-skeleton">
              <span className="club-member-skeleton-avatar" />
              <span className="club-member-skeleton-name club-member-skeleton-name-wide" />
            </div>
            <div className="club-member-skeleton">
              <span className="club-member-skeleton-avatar" />
              <span className="club-member-skeleton-name club-member-skeleton-name-short" />
            </div>
          </div>
        ) : peopleError ? (
          <p className="club-members-notice club-members-error" role="alert">
            {peopleError}
          </p>
        ) : people.length > 0 ? (
          <ul className="club-members-rows">
            {people.map((user) => {
              const rowKey = `person:${user.id}`;
              const selected =
                selectedMember?.kind === "person" && selectedMember.user.id === user.id;
              return (
                <li key={rowKey}>
                  <button
                    type="button"
                    className="club-member-row"
                    data-club-member-kind="person"
                    data-selected={selected ? "true" : undefined}
                    aria-current={selected ? "true" : undefined}
                    disabled={openingKey !== null}
                    aria-busy={openingKey === rowKey || undefined}
                    onClick={() => layout?.selectMember({ kind: "person", user })}
                    onDoubleClick={() => openDm(rowKey, { kind: "dm_human", peerUserId: user.id })}
                  >
                    <span className="club-member-avatar" data-avatar-shape="circle">
                      <ClubAvatar
                        avatarId={user.id}
                        name={user.name}
                        avatarUrl={user.avatarUrl}
                        size={32}
                        fontSize={12}
                      />
                    </span>
                    <span className="club-member-text">
                      <span className="club-member-name-line">
                        <span className="club-member-name">{user.name}</span>
                      </span>
                      <ClubMemberIdentifierText user={user} className="club-member-detail" />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="club-members-empty">
            <UsersIcon className="size-3.5 shrink-0 opacity-60" />
            <span>
              {needle
                ? gt("No matching members", { $context: "team member search" })
                : gt("No other team members yet")}
            </span>
          </p>
        )}
      </section>
    </div>
  );
}

function agentStatusLabel(entry: LocalAgentEntry) {
  if (!entry.connected) return msg("Offline");
  if (entry.status === "working") return msg("Running");
  return entry.status === "ready" ? msg("Online") : msg("Not configured");
}

export function ClubMembersWorkspace() {
  const gt = useGT();
  const messages = useMessages();
  const layout = useClubWorkspaceLayout();
  const localAgents = useLocalAgentEntries();
  const openAgentDm = useOpenClubAgentDm();
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const selected = layout?.selectedMember ?? null;

  const selectedAgent =
    selected?.kind === "agent"
      ? (localAgents.find(
          (entry) =>
            entry.environmentId === selected.environmentId && entry.agentId === selected.agentId,
        ) ?? null)
      : null;

  const startAgentChat = (entry: LocalAgentEntry, afterOpen?: () => void) => {
    if (opening) return;
    setOpening(true);
    setError("");
    void openAgentDm(entry.environmentId, entry.agentId, entry.agent, {
      resumeSetup: true,
      onOpen: () => {
        layout?.closeGroup();
        layout?.setNavigationMode("messages");
        layout?.clearSelectedTask();
        layout?.setTaskSourceRef(null);
        layout?.setTaskMaximized(false);
        afterOpen?.();
      },
    }).finally(() => setOpening(false));
  };

  const startPersonChat = (user: HubUser) => {
    if (opening) return;
    setOpening(true);
    setError("");
    void createClubHubRoom({ kind: "dm_human", peerUserId: user.id })
      .then((room) => {
        layout?.openGroup(room.id);
      })
      .catch((reason: unknown) => {
        setError(formatClubHubError(reason, gt("Couldn't open the DM")));
      })
      .finally(() => setOpening(false));
  };

  const errorNotice = error ? (
    <p className="club-members-notice club-members-error" role="alert">
      {error}
    </p>
  ) : null;

  if (selectedAgent) {
    return (
      <section
        aria-label={gt("Member details")}
        data-club-members-workspace=""
        className="club-members-agent-workspace"
      >
        <div className="club-members-agent-profile">
          <div data-club-members-agent-back="" className="absolute left-3 top-3 z-10">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={gt("Back to My Agents")}
              onClick={() => layout?.selectMember(null)}
            >
              <ArrowLeftIcon className="size-4" />
            </Button>
          </div>
          <ClubMemberAgentProfile
            key={`${selectedAgent.environmentId}:${selectedAgent.agentId}`}
            environmentId={selectedAgent.environmentId}
            agentId={selectedAgent.agentId}
            agent={selectedAgent.agent}
            dmThreadRef={
              selectedAgent.dmThreadId
                ? scopeThreadRef(selectedAgent.environmentId, selectedAgent.dmThreadId)
                : null
            }
            actions={
              <div className="flex flex-col items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={opening}
                  onClick={() => startAgentChat(selectedAgent)}
                >
                  <MessageSquareIcon className="size-4" />
                  {gt("Send message", { $context: "member profile button" })}
                </Button>
                {errorNotice}
              </div>
            }
            onRevealMessage={(threadRef, messageId) =>
              startAgentChat(selectedAgent, () =>
                layout?.revealProfileMessage(threadRef, messageId),
              )
            }
            onRemoved={() => layout?.selectMember(null)}
          />
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label={gt("Member details")}
      data-club-members-workspace=""
      className={
        selected?.kind !== "person" && localAgents.length > 0
          ? "club-members-agent-workspace"
          : "club-workspace-empty"
      }
    >
      {selected?.kind === "person" ? (
        <div className="club-member-profile-card">
          <div className="club-member-profile-avatar" data-avatar-shape="circle">
            <ClubAvatar
              avatarId={selected.user.id}
              name={selected.user.name}
              avatarUrl={selected.user.avatarUrl}
              size={64}
              fontSize={18}
            />
          </div>
          <div className="club-member-profile-heading">
            <h2 className="club-member-profile-name">{selected.user.name}</h2>
          </div>
          <ClubMemberIdentifierText
            user={selected.user}
            className="club-member-profile-detail"
            as="p"
          />
          {errorNotice}
          <div className="club-workspace-empty-actions">
            <Button type="button" disabled={opening} onClick={() => startPersonChat(selected.user)}>
              <MessageSquareIcon className="size-4" />
              {gt("Send message", { $context: "member profile button" })}
            </Button>
          </div>
        </div>
      ) : localAgents.length > 0 ? (
        <div className="club-agent-cards-page" data-club-agent-cards="">
          <header className="club-agent-cards-header">
            <h2 className="club-agent-cards-title">
              {gt("My Agents")}
              <span className="club-members-count">{localAgents.length}</span>
            </h2>
            <Button type="button" variant="outline" size="sm" onClick={() => setAddAgentOpen(true)}>
              <PlusIcon className="size-4" />
              {gt("Add Agent")}
            </Button>
          </header>
          <ul className="club-agent-cards">
            {localAgents.map((entry) => (
              <li key={entry.key}>
                <button
                  type="button"
                  className="club-agent-card"
                  onClick={() =>
                    layout?.selectMember({
                      kind: "agent",
                      environmentId: entry.environmentId,
                      agentId: entry.agentId,
                    })
                  }
                >
                  <span className="club-agent-card-head">
                    <span className="club-agent-card-avatar" data-avatar-shape="circle">
                      <span className="club-rail-agent-avatar" data-agent-status={entry.status}>
                        <ClubAvatar
                          avatarId={entry.agentId}
                          name={entry.agent.name}
                          avatarUrl={entry.agent.avatarUrl}
                          size={40}
                        />
                      </span>
                    </span>
                    <span className="club-member-text">
                      <span className="club-member-name">{entry.agent.name}</span>
                      <span className="club-agent-card-status" data-agent-online={entry.connected}>
                        {messages(agentStatusLabel(entry))}
                      </span>
                    </span>
                  </span>
                  <span className="club-agent-card-desc">
                    {entry.agent.description?.trim() || gt("No identity description")}
                  </span>
                  <span className="club-agent-card-meta">
                    <span className="club-agent-card-meta-item">
                      {entry.provider ? (
                        <ProviderInstanceIcon
                          driverKind={entry.provider.driver}
                          displayName={entry.provider.displayName ?? entry.provider.driver}
                          acpRegistryIconUrl={entry.provider.iconUrl}
                          size="compact"
                        />
                      ) : null}
                      <span className="truncate">
                        {entry.provider?.displayName ?? gt("No runtime selected")}
                      </span>
                    </span>
                    {entry.environmentLabel ? (
                      <span className="club-agent-card-meta-item">
                        <ServerIcon className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="truncate">{entry.environmentLabel}</span>
                      </span>
                    ) : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="club-workspace-empty-inner">
          <div className="club-workspace-empty-icon">
            <UsersIcon className="size-6" />
          </div>
          <h2 className="club-workspace-empty-title">{gt("Members and Agents")}</h2>
          <div className="club-workspace-empty-actions">
            <Button type="button" onClick={() => setAddAgentOpen(true)}>
              <PlusIcon className="size-4" />
              {gt("Add Agent")}
            </Button>
          </div>
        </div>
      )}
      {addAgentOpen ? <ClubAddAgentDialog onClose={() => setAddAgentOpen(false)} /> : null}
    </section>
  );
}

export function ClubMessagesEmptyWorkspace() {
  const zoom = useClubZoomMode();
  const hasHubSession = useClubHubHasSession();
  const showMembersEntry = hasHubSession && !zoom.enabled;
  const layout = useClubWorkspaceLayout();
  // 窄屏时消息列表收进抽屉，空态改为直接提供打开入口，而不是指向「左侧」。
  const { isMobile, setOpenMobile } = useSidebar();
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const gt = useGT();

  return (
    <section
      aria-label={gt("No conversation selected")}
      data-club-messages-empty=""
      className="club-workspace-empty"
    >
      <div className="club-workspace-empty-inner">
        <div className="club-workspace-empty-icon">
          <MessageSquareIcon className="size-6" />
        </div>
        <h2 className="club-workspace-empty-title">{gt("Choose a conversation to get started")}</h2>
        <div className="club-workspace-empty-actions">
          {isMobile ? (
            <Button type="button" onClick={() => setOpenMobile(true)}>
              <ListIcon className="size-4" />
              {gt("Open message list")}
            </Button>
          ) : null}
          <Button
            type="button"
            variant={isMobile ? "outline" : "default"}
            onClick={() => setAddAgentOpen(true)}
          >
            <PlusIcon className="size-4" />
            {gt("Add Agent")}
          </Button>
          {showMembersEntry && (
            <Button
              type="button"
              variant="outline"
              onClick={() => layout?.setNavigationMode("members")}
            >
              <UsersIcon className="size-4" />
              {gt("View members")}
            </Button>
          )}
        </div>
      </div>
      {addAgentOpen ? <ClubAddAgentDialog onClose={() => setAddAgentOpen(false)} /> : null}
    </section>
  );
}

export function ClubMemberIdentifierText({
  user,
  className,
  as: Tag = "span",
}: {
  user: HubUser;
  className: string;
  as?: "span" | "p";
}) {
  const gt = useGT();
  const identifier = clubMemberIdentifier(user);
  if (!identifier) return null;
  return (
    <Tag className={className}>
      {identifier.kind === "employeeCode"
        ? gt("Employee number: {code}", { code: identifier.value })
        : gt("Member ID: {id}", { id: identifier.value })}
    </Tag>
  );
}
