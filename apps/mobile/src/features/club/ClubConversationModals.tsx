import {
  candidateKey,
  clubMemberDirectoryScope,
  clubPublicRoomResults,
  collectRecentMembers,
  deduplicateClubPublicRoomJoins,
  DIRECTORY_PAGE_SIZE,
  searchClubGroupMemberDirectory,
  searchClubMemberDirectory,
  setMemberSelected,
  withoutRecentMembers,
  type ClubGroupCandidate,
} from "@t3tools/client-runtime/club-member-directory";
import {
  AuthSettingsWriteScope,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ThreadId,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type HubRoom,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg, useGT } from "gt-react-native";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import * as Dialog from "../../components/ui/Dialog";
import { SearchField } from "../../components/ui/SearchField";
import { Sheet } from "../../components/ui/Sheet";
import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { useAtomValue } from "@effect/atom-react";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { projectEnvironment } from "../../state/projects";
import { threadEnvironment } from "../../state/threads";
import { waitForThreadShell } from "../threads/threadForkNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { ClubGroupAvatar } from "./ClubGroupAvatar";
import { ClubAvatar } from "./ClubAvatarView";
import {
  createClubHubRoom,
  joinClubHubRoom,
  listClubHubPublicRooms,
  searchClubHubAgents,
  searchClubHubUsers,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubClient";
import { buildDefaultClubGroupName, defaultClubAgentAvatar } from "./clubMode";
import {
  connectClubComputerPairingUrl,
  readClubSavedEnvironments,
  runInteractiveClubComputerSync,
} from "./clubAccountAutoConnect";
import { getCurrentClubSession, useClubAccountAuth } from "./clubAccountAuth";
import { clubMobileRadius, useClubMobilePalette } from "./clubTheme";

export { buildDefaultClubGroupName, type ClubGroupCandidate };

export function ClubAddAgentModal(props: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly onCreated: (environmentId: EnvironmentId, agentId: string) => void;
  readonly onOpenComputers: () => void;
}) {
  if (!props.visible) return null;
  return (
    <ClubAddAgentModalBody
      onClose={props.onClose}
      onCreated={props.onCreated}
      onOpenComputers={props.onOpenComputers}
    />
  );
}

function ClubAddAgentModalBody(props: {
  readonly onClose: () => void;
  readonly onCreated: (environmentId: EnvironmentId, agentId: string) => void;
  readonly onOpenComputers: () => void;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const clubAccount = useClubAccountAuth();
  const { environments } = useWorkspaceState();
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [seed, setSeed] = useState(() => uuidv4());
  const [avatarUrl, setAvatarUrl] = useState(() => defaultClubAgentAvatar(seed));
  const creatingRef = useRef(false);
  const [creatingId, setCreatingId] = useState<EnvironmentId | null>(null);

  const connectedTargets = useMemo(
    () =>
      environments.filter(
        (entry) =>
          entry.isEnabled &&
          entry.connectionState === "connected" &&
          writable.has(entry.environmentId) &&
          operable.has(entry.environmentId),
      ),
    [environments, writable, operable],
  );
  const connectedLowScopeTargets = useMemo(
    () =>
      environments.filter(
        (entry) =>
          entry.isEnabled &&
          entry.connectionState === "connected" &&
          !(writable.has(entry.environmentId) && operable.has(entry.environmentId)),
      ),
    [environments, writable, operable],
  );
  const previewEnvId = connectedTargets[0]?.environmentId ?? environments[0]?.environmentId ?? null;

  const handleUpgradeLowScopeComputers = async () => {
    if (clubAccount.busy || connectedLowScopeTargets.length === 0) return;
    const lowScopeIds = new Set<string>(
      connectedLowScopeTargets.map((entry) => entry.environmentId),
    );
    await runInteractiveClubComputerSync({
      refreshComputers: (options) =>
        clubAccount.refreshComputers(
          readClubSavedEnvironments,
          connectClubComputerPairingUrl,
          options,
        ),
      readSavedEnvironments: readClubSavedEnvironments,
      confirm: Dialog.confirm,
      alert: Dialog.alert,
      filterCandidate: (computer) => lowScopeIds.has(computer.id),
    });
  };

  const shuffleAvatar = () => {
    void Haptics.selectionAsync();
    const nextSeed = uuidv4();
    setSeed(nextSeed);
    setAvatarUrl(defaultClubAgentAvatar(nextSeed));
  };

  const handleCreate = async (environmentId: EnvironmentId) => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreatingId(environmentId);
    const id = uuidv4();
    const result = await updateSettings({
      environmentId,
      input: { patch: { clubAgentCreate: { id, avatarUrl } } },
    }).finally(() => {
      creatingRef.current = false;
      setCreatingId(null);
    });
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Couldn't create Agent"),
        gt("Make sure the machine is online and try again."),
      );
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    props.onClose();
    props.onCreated(environmentId, id);
  };

  return (
    <Sheet title={gt("New Agent")} headerMode="inline" initialDetent={0.58} onClose={props.onClose}>
      <ScrollView
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) }}
        bounces={false}
      >
        <View style={styles.agentHero}>
          <View style={styles.avatarWrap}>
            <ClubAvatar
              environmentId={previewEnvId}
              avatarId={seed}
              avatarUrl={avatarUrl}
              name="A"
              size={76}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Shuffle avatar")}
              disabled={creatingId !== null}
              hitSlop={Platform.OS === "android" ? 10 : 8}
              onPress={shuffleAvatar}
              style={[
                styles.shuffleButton,
                { backgroundColor: palette.surface, borderColor: palette.hair },
              ]}
            >
              <SymbolView name="arrow.clockwise" size={14} tintColor={palette.ink} />
            </Pressable>
          </View>
        </View>

        <View style={styles.targetList}>
          {connectedTargets.length === 0 ? (
            <View
              style={[
                styles.emptyBox,
                { backgroundColor: palette.surface, borderColor: palette.hair },
              ]}
            >
              <Text style={[styles.emptyTitle, { color: palette.ink }]}>
                {connectedLowScopeTargets.length > 0
                  ? gt("Some machines need a connection permission upgrade")
                  : gt("No machines available")}
              </Text>
              {connectedLowScopeTargets.length > 0 ? (
                <Text style={[styles.emptySub, { color: palette.muted }]}>
                  {clubAccount.session
                    ? gt(
                        "Online machines are still using old connection credentials, so you can't create an Agent yet. Re-link with Club to upgrade permissions.",
                      )
                    : gt(
                        "Online machines don't have enough connection permission. Sign in to Club first or re-link them in Machines.",
                      )}
                </Text>
              ) : null}
              {connectedLowScopeTargets.length > 0 && clubAccount.session ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    disabled={clubAccount.busy}
                    onPress={() => void handleUpgradeLowScopeComputers()}
                    style={[
                      styles.primaryButton,
                      {
                        backgroundColor: palette.statusRunning,
                        opacity: clubAccount.busy ? 0.6 : 1,
                      },
                    ]}
                  >
                    <Text style={[styles.primaryButtonText, { color: palette.onStatus }]}>
                      {clubAccount.busy
                        ? gt("Checking for upgrades…")
                        : gt("Upgrade connection permission")}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={clubAccount.busy}
                    onPress={() => {
                      props.onClose();
                      props.onOpenComputers();
                    }}
                    style={styles.secondaryActionButton}
                  >
                    <Text style={[styles.secondaryActionText, { color: palette.muted }]}>
                      {gt("View machines")}
                    </Text>
                  </Pressable>
                </>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    props.onClose();
                    props.onOpenComputers();
                  }}
                  style={[styles.primaryButton, { backgroundColor: palette.statusRunning }]}
                >
                  <Text style={[styles.primaryButtonText, { color: palette.onStatus }]}>
                    {gt("View machines")}
                  </Text>
                </Pressable>
              )}
            </View>
          ) : (
            <>
              {connectedTargets.map((target) => {
                const busy = creatingId === target.environmentId;
                const hasDuplicateLabel = connectedTargets.some(
                  (other) => other !== target && other.environmentLabel === target.environmentLabel,
                );
                return (
                  <Pressable
                    key={target.environmentId}
                    accessibilityRole="button"
                    disabled={creatingId !== null}
                    onPress={() => void handleCreate(target.environmentId)}
                    style={({ pressed }) => [
                      styles.targetRow,
                      {
                        backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                        borderColor: palette.hair,
                        opacity: creatingId !== null && !busy ? 0.5 : 1,
                      },
                    ]}
                  >
                    <View style={[styles.targetIcon, { backgroundColor: palette.surfaceRaised }]}>
                      <SymbolView name="desktopcomputer" size={18} tintColor={palette.ink} />
                    </View>
                    <View style={styles.targetCopy}>
                      <Text numberOfLines={1} style={[styles.targetName, { color: palette.ink }]}>
                        {target.environmentLabel}
                      </Text>
                      {hasDuplicateLabel ? (
                        <Text
                          numberOfLines={1}
                          style={[styles.targetSub, { color: palette.muted }]}
                        >
                          {target.displayUrl}
                        </Text>
                      ) : null}
                    </View>
                    {busy ? (
                      <ActivityIndicator size="small" color={palette.muted} />
                    ) : (
                      <SymbolView name="chevron.right" size={14} tintColor={palette.muted} />
                    )}
                  </Pressable>
                );
              })}
              {connectedLowScopeTargets.length > 0 && clubAccount.session ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={clubAccount.busy || creatingId !== null}
                  onPress={() => void handleUpgradeLowScopeComputers()}
                  style={[
                    styles.upgradeBanner,
                    {
                      backgroundColor: palette.surface,
                      borderColor: palette.hair,
                      opacity: clubAccount.busy ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.upgradeBannerText, { color: palette.muted }]}>
                    {gt(
                      "{count, plural, =1 {{count} more online machine uses old connection permissions} other {{count} more online machines use old connection permissions}}",
                      { count: connectedLowScopeTargets.length },
                    )}
                  </Text>
                  <Text style={[styles.upgradeBannerAction, { color: palette.statusRunning }]}>
                    {clubAccount.busy ? gt("Working…") : gt("Upgrade permissions")}
                  </Text>
                </Pressable>
              ) : null}
            </>
          )}
        </View>
      </ScrollView>
    </Sheet>
  );
}

export function ClubAddGroupModal(props: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly onOpenRoom: (room: HubRoom) => void;
  readonly onSignInClub: () => void;
}) {
  if (!props.visible) return null;
  return (
    <ClubAddGroupModalBody
      onClose={props.onClose}
      onOpenRoom={props.onOpenRoom}
      onSignInClub={props.onSignInClub}
    />
  );
}

function ClubAddGroupModalBody(props: {
  readonly onClose: () => void;
  readonly onOpenRoom: (room: HubRoom) => void;
  readonly onSignInClub: () => void;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const clubAccount = useClubAccountAuth();
  const hubState = useClubHubState();
  const [tab, setTab] = useState<"create" | "join">("create");
  const hasSession = clubAccount.session !== null;

  return (
    <Sheet
      title={gt("Start group chat")}
      headerMode="inline"
      initialDetent={0.86}
      avoidsKeyboard
      onClose={props.onClose}
    >
      <View style={[styles.panelRoot, { paddingBottom: Math.max(insets.bottom, 16) }]}>
        {!clubAccount.hubUrl ? (
          <LocalGroupPanel onClose={props.onClose} />
        ) : !hasSession ? (
          <View style={styles.centeredBody}>
            <Text style={[styles.emptyTitle, { color: palette.ink }]}>
              {gt("Sign in to Club first")}
            </Text>
            {hubState.error ? (
              <Text style={[styles.emptySub, { color: palette.muted }]}>{hubState.error}</Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                props.onClose();
                props.onSignInClub();
              }}
              style={[styles.primaryButton, { backgroundColor: palette.statusRunning }]}
            >
              <Text style={[styles.primaryButtonText, { color: palette.onStatus }]}>
                {gt("Sign in with Club")}
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            <View style={styles.segmentWrap}>
              <View style={[styles.segmentBar, { backgroundColor: palette.surfaceRaised }]}>
                {(
                  [
                    ["create", gt("New group chat")],
                    ["join", gt("Join public group")],
                  ] as const
                ).map(([key, label]) => {
                  const active = tab === key;
                  return (
                    <Pressable
                      key={key}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: active }}
                      hitSlop={
                        Platform.OS === "android" ? { top: 6, bottom: 6 } : { top: 4, bottom: 4 }
                      }
                      onPress={() => setTab(key)}
                      style={[
                        styles.segmentItem,
                        active ? { backgroundColor: palette.surface } : null,
                      ]}
                    >
                      <Text
                        style={[
                          styles.segmentText,
                          { color: active ? palette.ink : palette.muted },
                        ]}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
            {tab === "create" && clubAccount.session ? (
              <CreateGroupPanel
                selfName={clubAccount.session.user.name}
                selfUserId={clubAccount.session.user.id}
                onOpen={(room) => {
                  props.onClose();
                  props.onOpenRoom(room);
                }}
              />
            ) : clubAccount.session ? (
              <JoinPublicGroupPanel
                scope={clubMemberDirectoryScope(
                  clubAccount.session.hubUrl,
                  clubAccount.session.user.id,
                )}
                onOpen={(room) => {
                  props.onClose();
                  props.onOpenRoom(room);
                }}
              />
            ) : null}
          </>
        )}
      </View>
    </Sheet>
  );
}

type LocalAgent = ClubGroupCandidate & { environmentId: EnvironmentId; agentId: string };

function LocalGroupPanel({ onClose }: { onClose: () => void }) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const { environments } = useWorkspaceState();
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const create = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const scratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const agents: LocalAgent[] = environments.flatMap((machine) => {
    const { environmentId } = machine;
    if (
      !machine.isEnabled ||
      machine.connectionState !== "connected" ||
      !operable.has(environmentId)
    )
      return [];
    const settings = configs.get(environmentId)?.settings.clubAgents ?? {};
    return Object.entries(settings).flatMap(([agentId, agent]) =>
      agent.modelSelection
        ? [
            {
              id: JSON.stringify([environmentId, agentId]),
              agentId,
              environmentId,
              kind: "agent" as const,
              name: agent.name,
              identifier: machine.environmentLabel,
              ...(agent.avatarUrl ? { avatarUrl: agent.avatarUrl } : {}),
            },
          ]
        : [],
    );
  });
  const submit = async (selected: ClubGroupCandidate[], title: string) => {
    const members = selected.map((item) => agents.find((agent) => agent.id === item.id));
    const lead = members[0];
    if (!lead || members.some((item) => item?.environmentId !== lead.environmentId))
      throw new Error(gt("No available local environment to create a group"));
    const { environmentId, agentId } = lead;
    const primary = configs.get(environmentId)?.settings.clubAgents[agentId];
    if (!primary?.modelSelection) throw new Error(gt("Couldn't create group"));
    let projectId = primary.defaultProjectId;
    if (!projectId) {
      const project = await scratch({ environmentId, input: {} });
      if (project._tag !== "Success") throw new Error(gt("Couldn't create group"));
      projectId = project.value.id;
    }
    const threadId = ThreadId.make("club-local-group:" + uuidv4());
    const result = await create({
      environmentId,
      input: {
        threadId,
        projectId,
        title,
        modelSelection: primary.modelSelection,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        club: { kind: "group", agentId, memberAgentIds: members.map((item) => item!.agentId) },
      },
    });
    if (result._tag !== "Success") throw new Error(gt("Couldn't create group"));
    await waitForThreadShell(scopeThreadRef(environmentId, threadId));
    onClose();
    selectDetail({ name: "Thread", params: { environmentId, threadId } });
  };
  return <CreateGroupPanel local={{ agents, submit }} />;
}

function CreateGroupPanel(
  props:
    | {
        readonly local?: undefined;
        readonly selfName: string;
        readonly selfUserId: string;
        readonly onOpen: (room: HubRoom) => void;
      }
    | {
        readonly local: {
          agents: LocalAgent[];
          submit: (members: ClubGroupCandidate[], title: string) => Promise<void>;
        };
        readonly selfName?: undefined;
        readonly selfUserId?: undefined;
      },
) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const rooms = useClubHubRooms();
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [selected, setSelected] = useState<ClubGroupCandidate[]>([]);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [purposeExpanded, setPurposeExpanded] = useState(false);
  const [isPublic, setIsPublic] = useState(false);
  const [pending, setPending] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const requestIdRef = useRef<{ readonly payloadKey: string; readonly id: string } | null>(null);
  const [hubDirectory, setDirectory] = useState<{
    readonly key: string;
    readonly people: readonly ClubGroupCandidate[];
    readonly agents: readonly ClubGroupCandidate[];
    readonly hasMore: boolean;
    readonly error: string;
  }>({ key: "", people: [], agents: [], hasMore: false, error: "" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 成员搜索防抖。
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 180);
    return () => clearTimeout(timer);
  }, [query]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 从 Hub 查询可选成员与当前用户的 Agent 目录。
  useEffect(() => {
    if (props.local) return;
    return searchClubGroupMemberDirectory({
      searchUsers: searchClubHubUsers,
      searchAgents: searchClubHubAgents,
      query: debouncedQuery,
      selfUserId: props.selfUserId,
      formatError: (reason, kind) =>
        reason instanceof Error
          ? reason.message
          : kind === "person"
            ? m(msg("Couldn't load members"))
            : m(msg("Couldn't load Agents")),
      publish: ({ people, agents, hasMorePeople, hasMoreAgents, error }) =>
        setDirectory({
          key: debouncedQuery,
          people,
          agents,
          hasMore: hasMorePeople || hasMoreAgents,
          error,
        }),
    });
  }, [debouncedQuery, props.local, props.selfUserId]);

  const selectedHost = props.local?.agents.find(
    (agent) => agent.id === selected[0]?.id,
  )?.environmentId;
  const directory = props.local
    ? {
        key: debouncedQuery,
        people: [],
        hasMore: false,
        error: "",
        agents: props.local.agents.filter(
          (agent) =>
            (!selectedHost || agent.environmentId === selectedHost) &&
            agent.name.toLowerCase().includes(debouncedQuery.toLowerCase()),
        ),
      }
    : hubDirectory;

  const searching = directory.key !== debouncedQuery;
  const selectedKeys = new Set(selected.map(candidateKey));
  const recentPeople =
    !props.local && !debouncedQuery && !searching
      ? collectRecentMembers(rooms, props.selfUserId, directory.people)
      : [];
  const otherPeople = withoutRecentMembers(directory.people, recentPeople);
  const isFiltering = debouncedQuery.length > 0;
  const flatMatches = isFiltering ? [...directory.agents, ...directory.people] : [];

  const toggleCandidate = (candidate: ClubGroupCandidate) => {
    void Haptics.selectionAsync();
    setSelected((current) => setMemberSelected(current, candidate) ?? current);
  };

  const trimmedName = name.trim();
  const trimmedDescription = description.trim();
  const showPurpose = isPublic || purposeExpanded || trimmedDescription.length > 0;
  const autoName = props.local
    ? selected
        .slice(0, 3)
        .map((agent) => agent.name)
        .join(", ")
        .slice(0, 128)
    : buildDefaultClubGroupName(selected, props.selfName);
  const effectiveName = isPublic ? trimmedName : trimmedName || autoName;
  const canSubmit = effectiveName.length > 0 && !pending && (!props.local || selected.length > 0);
  const footerHint = isPublic
    ? trimmedName
      ? gt("Public group · {name}", { name: trimmedName })
      : gt("Public groups need a name")
    : trimmedName
      ? gt("Private group · {name}", { name: trimmedName })
      : autoName
        ? gt("Will be named: {name}", { name: autoName })
        : gt("Pick members or enter a name to create");

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setPending(true);
    setSubmitError("");
    if (props.local) {
      try {
        await props.local.submit(selected, effectiveName);
      } catch (error) {
        setSubmitError(error instanceof Error ? error.message : gt("Couldn't create group"));
      } finally {
        setPending(false);
      }
      return;
    }
    const members = selected
      .map((member) => ({
        actorKind: member.kind === "agent" ? ("agent" as const) : ("user" as const),
        actorId: member.id,
      }))
      .sort((a, b) => a.actorKind.localeCompare(b.actorKind) || a.actorId.localeCompare(b.actorId));
    const visibility: "public" | "private" = isPublic ? "public" : "private";
    const payloadKey = JSON.stringify({
      name: effectiveName,
      description: trimmedDescription,
      visibility,
      members,
    });
    if (requestIdRef.current?.payloadKey !== payloadKey) {
      requestIdRef.current = { payloadKey, id: uuidv4() };
    }
    const payload = {
      kind: "group" as const,
      name: effectiveName,
      ...(trimmedDescription ? { description: trimmedDescription } : {}),
      visibility,
      ...(members.length > 0 ? { members } : {}),
      requestId: requestIdRef.current.id,
    };
    try {
      const room = await createClubHubRoom(payload);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      props.onOpen(room);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : gt("Couldn't create group"));
    }
    setPending(false);
  };

  const renderCandidateRow = (candidate: ClubGroupCandidate) => {
    const checked = selectedKeys.has(candidateKey(candidate));
    return (
      <Pressable
        key={candidateKey(candidate)}
        accessibilityRole="checkbox"
        accessibilityState={{ checked }}
        onPress={() => toggleCandidate(candidate)}
        style={({ pressed }) => [
          styles.memberRow,
          { backgroundColor: pressed ? palette.surfaceOverlay : "transparent" },
        ]}
      >
        <ClubAvatar
          environmentId={
            props.local?.agents.find((item) => item.id === candidate.id)?.environmentId ?? null
          }
          avatarId={candidate.id}
          avatarUrl={candidate.avatarUrl ?? null}
          name={candidate.name}
          size={30}
          fontSize={12}
        />
        <View style={styles.memberMeta}>
          <View style={styles.memberNameRow}>
            <Text numberOfLines={1} style={[styles.memberName, { color: palette.ink }]}>
              {candidate.name}
            </Text>
            <SymbolView
              name={candidate.kind === "agent" ? "robot" : "person.crop.circle"}
              size={12}
              tintColor={candidate.kind === "agent" ? palette.statusRunning : palette.muted}
            />
          </View>
          <Text numberOfLines={1} style={[styles.memberId, { color: palette.muted }]}>
            {candidate.identifier}
          </Text>
        </View>
        <View
          style={[
            styles.checkbox,
            {
              borderColor: checked ? palette.statusRunning : palette.muted,
              backgroundColor: checked ? palette.statusRunning : "transparent",
            },
          ]}
        >
          {checked ? <SymbolView name="checkmark" size={11} tintColor={palette.onStatus} /> : null}
        </View>
      </Pressable>
    );
  };

  return (
    <View style={styles.panelRoot}>
      <ScrollView
        style={styles.panelScroll}
        contentContainerStyle={styles.panelContent}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionHeading, { color: palette.ink }]}>
            {gt("Choose members")}
          </Text>
          <Text style={[styles.sectionCount, { color: palette.muted }]}>
            {gt("{count} selected", { count: selected.length })}
          </Text>
        </View>

        {selected.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipRow}
          >
            {selected.map((candidate) => (
              <Pressable
                key={candidateKey(candidate)}
                accessibilityRole="button"
                accessibilityLabel={gt("Remove {name}", { name: candidate.name })}
                onPress={() => toggleCandidate(candidate)}
                style={[styles.selectedChip, { backgroundColor: palette.surfaceRaised }]}
              >
                <ClubAvatar
                  environmentId={
                    props.local?.agents.find((item) => item.id === candidate.id)?.environmentId ??
                    null
                  }
                  avatarId={candidate.id}
                  avatarUrl={candidate.avatarUrl ?? null}
                  name={candidate.name}
                  size={22}
                  fontSize={10}
                />
                <Text numberOfLines={1} style={[styles.chipName, { color: palette.ink }]}>
                  {candidate.name}
                </Text>
                <SymbolView name="xmark" size={10} tintColor={palette.muted} />
              </Pressable>
            ))}
          </ScrollView>
        ) : null}

        <SearchField
          autoFocus={false}
          className="w-full"
          accessibilityLabel={gt("Search members")}
          placeholder={
            selected.length > 0
              ? gt("Search more members")
              : gt("Search by member name, account, or ID")
          }
          value={query}
          onChangeText={setQuery}
        />

        <View
          style={[
            styles.pickerBox,
            { backgroundColor: palette.surface, borderColor: palette.hair },
          ]}
        >
          {searching ? (
            <View style={styles.pickerStatus}>
              <ActivityIndicator size="small" color={palette.muted} />
              <Text style={[styles.pickerStatusText, { color: palette.muted }]}>
                {gt("Searching…")}
              </Text>
            </View>
          ) : isFiltering ? (
            flatMatches.length > 0 ? (
              flatMatches.map(renderCandidateRow)
            ) : (
              <Text style={[styles.pickerEmpty, { color: palette.muted }]}>
                {directory.error || gt("No matching members")}
              </Text>
            )
          ) : recentPeople.length === 0 &&
            directory.agents.length === 0 &&
            otherPeople.length === 0 ? (
            <Text style={[styles.pickerEmpty, { color: palette.muted }]}>
              {directory.error || gt("No members to choose from")}
            </Text>
          ) : (
            <>
              {recentPeople.length > 0 ? (
                <>
                  <Text style={[styles.groupLabel, { color: palette.muted }]}>
                    {gt("Recent contacts")}
                  </Text>
                  {recentPeople.map(renderCandidateRow)}
                </>
              ) : null}
              {directory.agents.length > 0 ? (
                <>
                  <Text style={[styles.groupLabel, { color: palette.muted }]}>
                    {gt("My Agents")}
                  </Text>
                  {directory.agents.map(renderCandidateRow)}
                </>
              ) : null}
              {otherPeople.length > 0 ? (
                <>
                  {recentPeople.length > 0 || directory.agents.length > 0 ? (
                    <Text style={[styles.groupLabel, { color: palette.muted }]}>
                      {gt("All members")}
                    </Text>
                  ) : null}
                  {otherPeople.map(renderCandidateRow)}
                </>
              ) : null}
            </>
          )}
          {directory.hasMore ? (
            <Text style={[styles.moreHint, { color: palette.muted }]}>
              {debouncedQuery
                ? gt("More than {count} members match. Keep typing to narrow it down.", {
                    count: DIRECTORY_PAGE_SIZE,
                  })
                : gt("Showing only the first {count} members. Type a keyword to find someone.", {
                    count: DIRECTORY_PAGE_SIZE,
                  })}
            </Text>
          ) : null}
        </View>

        <View style={[styles.settingsDivider, { borderTopColor: palette.hair }]}>
          <Text style={[styles.sectionHeading, { color: palette.ink }]}>
            {gt("Group settings")}
          </Text>
          <TextInput
            accessibilityLabel={gt("Group name")}
            maxLength={128}
            placeholder={isPublic ? gt("Group name (required)") : gt("Group name (optional)")}
            placeholderTextColor={palette.muted}
            value={name}
            onChangeText={setName}
            style={[styles.input, { backgroundColor: palette.surfaceRaised, color: palette.ink }]}
          />

          {!props.local && (
            <>
              {showPurpose ? (
                <View style={{ gap: 4 }}>
                  <TextInput
                    accessibilityLabel={gt("Group purpose")}
                    multiline
                    maxLength={500}
                    placeholder={gt("Group purpose (optional)")}
                    placeholderTextColor={palette.muted}
                    value={description}
                    onChangeText={setDescription}
                    style={[
                      styles.textarea,
                      { backgroundColor: palette.surfaceRaised, color: palette.ink },
                    ]}
                  />
                  {!isPublic && !trimmedDescription ? (
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={
                        Platform.OS === "android"
                          ? { top: 12, bottom: 12 }
                          : { top: 10, bottom: 10 }
                      }
                      onPress={() => setPurposeExpanded(false)}
                      style={{ alignSelf: "flex-end", paddingVertical: 2 }}
                    >
                      <Text style={[styles.linkText, { color: palette.muted }]}>
                        {gt("Collapse")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  hitSlop={
                    Platform.OS === "android" ? { top: 12, bottom: 12 } : { top: 10, bottom: 10 }
                  }
                  onPress={() => setPurposeExpanded(true)}
                  style={styles.addPurposeBtn}
                >
                  <SymbolView name="plus" size={12} tintColor={palette.muted} />
                  <Text style={[styles.linkText, { color: palette.muted }]}>
                    {gt("Add group purpose")}
                  </Text>
                </Pressable>
              )}

              <View style={[styles.publicCard, { backgroundColor: palette.surfaceRaised }]}>
                <View style={{ flex: 1, gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <SymbolView
                      name="globe"
                      size={14}
                      tintColor={isPublic ? palette.statusRunning : palette.muted}
                    />
                    <Text style={[styles.publicTitle, { color: palette.ink }]}>
                      {gt("Public group")}
                    </Text>
                  </View>
                  <Text style={[styles.publicSub, { color: palette.muted }]}>
                    {isPublic
                      ? gt("Anyone can find and join this group.")
                      : gt("Invite-only. Turn on so anyone can find and join.")}
                  </Text>
                </View>
                <Switch value={isPublic} onValueChange={setIsPublic} />
              </View>
            </>
          )}
        </View>

        {submitError ? (
          <Text style={[styles.errorText, { color: palette.statusFailed }]}>{submitError}</Text>
        ) : null}
      </ScrollView>

      <View style={[styles.footerBar, { borderTopColor: palette.hair }]}>
        <Text numberOfLines={1} style={[styles.footerHint, { color: palette.muted }]}>
          {footerHint}
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={!canSubmit}
          onPress={() => void handleSubmit()}
          style={[
            styles.submitBtn,
            {
              backgroundColor: canSubmit ? palette.statusRunning : palette.surfaceRaised,
            },
          ]}
        >
          <Text
            style={[styles.submitBtnText, { color: canSubmit ? palette.onStatus : palette.muted }]}
          >
            {pending ? gt("Creating…") : gt("Create group chat")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function JoinPublicGroupPanel({
  scope,
  onOpen,
}: {
  scope: string;
  onOpen: (room: HubRoom) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const trimmed = query.trim();

  return (
    <View style={styles.panelRoot}>
      <View style={styles.joinSearchWrap}>
        <SearchField
          autoFocus={false}
          className="w-full"
          accessibilityLabel={gt("Search public group chats")}
          placeholder={gt("Search public group chats")}
          value={query}
          onChangeText={setQuery}
        />
      </View>
      <ScrollView
        style={styles.panelScroll}
        contentContainerStyle={styles.panelContent}
        keyboardShouldPersistTaps="handled"
      >
        <ClubPublicRoomResults
          key={JSON.stringify([scope, trimmed])}
          scope={scope}
          query={trimmed}
          onOpen={onOpen}
        />
      </ScrollView>
    </View>
  );
}

const joinPublicRoom = deduplicateClubPublicRoomJoins(joinClubHubRoom);

// The caller keys these results by account and query so a new search starts fresh.
export function ClubPublicRoomResults({
  scope,
  query,
  inbox,
  onOpen,
}: {
  scope: string;
  query: string;
  inbox?: {
    roomIds: ReadonlySet<string>;
    hasResults: boolean;
  };
  onOpen: (room: HubRoom) => void;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const joinedRooms = useClubHubRooms();
  const [directory, setDirectory] = useState<
    { rooms: readonly HubRoom[]; error?: never } | { error: string; rooms?: never } | null
  >(null);
  const [attempt, setAttempt] = useState(0);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<{ roomId: string; message: string } | null>(null);
  const joining = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Navigation after a join belongs to the results still on screen.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the public directory for the active account and search.
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(
      () => {
        if (!isCurrentScope(scope)) return;
        void listClubHubPublicRooms({ q: query, limit: 24 }).then(
          (rooms) => {
            if (!cancelled && isCurrentScope(scope)) setDirectory({ rooms });
          },
          (reason: unknown) => {
            if (!cancelled && isCurrentScope(scope)) {
              setDirectory({
                error:
                  reason instanceof Error
                    ? reason.message
                    : m(msg("Couldn't search public groups")),
              });
            }
          },
        );
      },
      attempt === 0 ? 180 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [scope, query, attempt]);

  const open = async (room: HubRoom, joined: boolean) => {
    if (joining.current || !isCurrentScope(scope)) return;
    if (joined) {
      onOpen(room);
      return;
    }
    joining.current = true;
    setPendingId(room.id);
    setJoinError(null);
    const isCurrent = () => mounted.current && isCurrentScope(scope);
    try {
      const joinedRoom = await joinPublicRoom(scope, room.id);
      if (isCurrent()) onOpen(joinedRoom);
    } catch (reason) {
      if (isCurrent()) {
        setJoinError({
          roomId: room.id,
          message: reason instanceof Error ? reason.message : gt("Couldn't join group chat"),
        });
      }
    }
    joining.current = false;
    if (isCurrent()) setPendingId(null);
  };

  const results = clubPublicRoomResults(directory?.rooms ?? [], joinedRooms, inbox?.roomIds);
  if (directory?.rooms && results.length === 0 && inbox?.hasResults) return null;

  return (
    <View style={inbox ? styles.publicInboxResults : styles.publicResults}>
      {inbox && (results.length > 0 || directory?.error !== undefined) ? (
        <Text
          accessibilityRole="header"
          style={[styles.pickerStatusText, { color: palette.muted }]}
        >
          {gt("Public groups")}
        </Text>
      ) : null}
      {directory === null ? (
        <View style={styles.pickerStatus}>
          <ActivityIndicator size="small" color={palette.muted} />
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.pickerStatusText, { color: palette.muted }]}
          >
            {gt("Searching…")}
          </Text>
        </View>
      ) : directory.error !== undefined ? (
        <View style={styles.pickerStatus}>
          <Text
            accessibilityRole="alert"
            style={[styles.errorText, { color: palette.statusFailed, flex: 1 }]}
          >
            {directory.error}
          </Text>
          <Pressable
            accessibilityRole="button"
            hitSlop={
              Platform.OS === "android"
                ? { top: 6, bottom: 6, left: 4, right: 4 }
                : { top: 4, bottom: 4, left: 4, right: 4 }
            }
            style={[styles.joinBtn, { backgroundColor: palette.surfaceRaised }]}
            onPress={() => {
              setDirectory(null);
              setAttempt((value) => value + 1);
            }}
          >
            <Text style={[styles.joinBtnText, { color: palette.statusRunning }]}>
              {gt("Retry")}
            </Text>
          </Pressable>
        </View>
      ) : results.length === 0 ? (
        <Text style={[styles.pickerEmpty, { color: palette.muted }]}>
          {inbox ? gt("No chats found") : gt("No matching public groups")}
        </Text>
      ) : (
        results.map(({ room, joinedRoom }) => {
          const title = room.name ?? gt("Untitled group chat");
          const error = joinError?.roomId === room.id ? joinError.message : null;
          return (
            <View key={room.id}>
              <View
                style={[
                  styles.publicRoomRow,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                {joinedRoom ? (
                  <ClubGroupAvatar members={joinedRoom.members} size={40} />
                ) : (
                  <View style={[styles.publicInitial, { backgroundColor: palette.surfaceRaised }]}>
                    <Text style={[styles.memberName, { color: palette.muted }]}>
                      {Array.from(title.trim())[0]}
                    </Text>
                  </View>
                )}
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={[styles.memberName, { color: palette.ink }]}>
                    {title}
                  </Text>
                  {room.description ? (
                    <Text numberOfLines={1} style={[styles.memberId, { color: palette.muted }]}>
                      {room.description}
                    </Text>
                  ) : null}
                </View>
                <Pressable
                  accessibilityRole="button"
                  disabled={pendingId !== null}
                  hitSlop={
                    Platform.OS === "android"
                      ? { top: 6, bottom: 6, left: 4, right: 4 }
                      : { top: 4, bottom: 4, left: 4, right: 4 }
                  }
                  onPress={() => void open(room, joinedRoom !== undefined)}
                  style={[styles.joinBtn, { backgroundColor: palette.surfaceRaised }]}
                >
                  <Text style={[styles.joinBtnText, { color: palette.statusRunning }]}>
                    {pendingId === room.id
                      ? gt("Working…")
                      : error
                        ? gt("Retry")
                        : joinedRoom
                          ? gt("Open", { $context: "button that opens a joined group chat" })
                          : gt("Join", { $context: "button that joins a group chat" })}
                  </Text>
                </Pressable>
              </View>
              {error ? (
                <Text
                  accessibilityRole="alert"
                  style={[styles.errorText, { color: palette.statusFailed }]}
                >
                  {error}
                </Text>
              ) : null}
            </View>
          );
        })
      )}
    </View>
  );
}

function isCurrentScope(scope: string) {
  const session = getCurrentClubSession();
  return (
    scope !== "" && clubMemberDirectoryScope(session?.hubUrl, session?.user.id ?? null) === scope
  );
}

export function ClubDirectMessageModal(props: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly onOpenRoom: (room: HubRoom) => void;
  readonly onSignInClub: () => void;
}) {
  if (!props.visible) return null;
  return (
    <ClubDirectMessageModalBody
      onClose={props.onClose}
      onOpenRoom={props.onOpenRoom}
      onSignInClub={props.onSignInClub}
    />
  );
}

function ClubDirectMessageModalBody(props: {
  readonly onClose: () => void;
  readonly onOpenRoom: (room: HubRoom) => void;
  readonly onSignInClub: () => void;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const clubAccount = useClubAccountAuth();
  const rooms = useClubHubRooms();
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [directory, setDirectory] = useState<{
    readonly key: string;
    readonly items: readonly ClubGroupCandidate[];
    readonly error: string;
  }>({ key: "", items: [], error: "" });
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const selfUserId = clubAccount.session?.user.id ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 成员搜索防抖。
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 180);
    return () => clearTimeout(timer);
  }, [query]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 拉取可发起 1:1 私聊的团队成员目录。
  useEffect(() => {
    if (!selfUserId) return;
    let cancelled = false;
    void searchClubMemberDirectory(searchClubHubUsers, debouncedQuery, selfUserId)
      .then(({ items }) => {
        if (!cancelled) setDirectory({ key: debouncedQuery, items, error: "" });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setDirectory({
            key: debouncedQuery,
            items: [],
            error: error instanceof Error ? error.message : m(msg("Couldn't search members")),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selfUserId, debouncedQuery]);

  const searching = directory.key !== debouncedQuery;
  const recentPeople = useMemo(
    () =>
      !debouncedQuery && !searching ? collectRecentMembers(rooms, selfUserId, directory.items) : [],
    [debouncedQuery, searching, rooms, selfUserId, directory.items],
  );
  const otherUsers = withoutRecentMembers(directory.items, recentPeople);

  const startDm = async (peerUserId: string) => {
    if (pendingId !== null) return;
    setPendingId(peerUserId);
    setActionError("");
    try {
      const room = await createClubHubRoom({ kind: "dm_human", peerUserId });
      props.onClose();
      props.onOpenRoom(room);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : gt("Couldn't start direct message"));
    }
    setPendingId(null);
  };

  const renderUserRow = (user: ClubGroupCandidate) => {
    const busy = pendingId === user.id;
    return (
      <Pressable
        key={user.id}
        accessibilityRole="button"
        disabled={pendingId !== null}
        onPress={() => void startDm(user.id)}
        style={({ pressed }) => [
          styles.memberRow,
          { backgroundColor: pressed ? palette.surfaceOverlay : "transparent" },
        ]}
      >
        <ClubAvatar
          environmentId={null}
          avatarId={user.id}
          avatarUrl={user.avatarUrl ?? null}
          name={user.name}
          size={34}
          fontSize={13}
        />
        <View style={styles.memberMeta}>
          <Text numberOfLines={1} style={[styles.memberName, { color: palette.ink }]}>
            {user.name}
          </Text>
          <Text numberOfLines={1} style={[styles.memberId, { color: palette.muted }]}>
            {user.identifier}
          </Text>
        </View>
        <Text style={[styles.joinBtnText, { color: palette.statusRunning }]}>
          {busy
            ? gt("Opening…")
            : gt("Message", { $context: "button that starts a direct message" })}
        </Text>
      </Pressable>
    );
  };

  return (
    <Sheet
      title={gt("Start direct message")}
      headerMode="inline"
      initialDetent={0.84}
      avoidsKeyboard
      onClose={props.onClose}
    >
      <View style={[styles.panelRoot, { paddingBottom: Math.max(insets.bottom, 16) }]}>
        {!selfUserId ? (
          <View style={styles.centeredBody}>
            <Text style={[styles.emptyTitle, { color: palette.ink }]}>
              {gt("Sign in to Club first")}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                props.onClose();
                props.onSignInClub();
              }}
              style={[styles.primaryButton, { backgroundColor: palette.statusRunning }]}
            >
              <Text style={[styles.primaryButtonText, { color: palette.onStatus }]}>
                {gt("Sign in with Club")}
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            <View style={styles.joinSearchWrap}>
              <SearchField
                autoFocus={false}
                className="w-full"
                accessibilityLabel={gt("Search members")}
                placeholder={gt("Search by member name, account, or ID")}
                value={query}
                onChangeText={setQuery}
              />
            </View>
            <ScrollView
              style={styles.panelScroll}
              contentContainerStyle={styles.panelContent}
              keyboardShouldPersistTaps="handled"
            >
              {searching ? (
                <View style={styles.pickerStatus}>
                  <ActivityIndicator size="small" color={palette.muted} />
                  <Text style={[styles.pickerStatusText, { color: palette.muted }]}>
                    {gt("Searching…")}
                  </Text>
                </View>
              ) : recentPeople.length === 0 && otherUsers.length === 0 ? (
                <Text style={[styles.pickerEmpty, { color: palette.muted }]}>
                  {actionError || directory.error || gt("No matching members")}
                </Text>
              ) : (
                <View
                  style={[
                    styles.pickerBox,
                    { backgroundColor: palette.surface, borderColor: palette.hair },
                  ]}
                >
                  {recentPeople.length > 0 ? (
                    <>
                      <Text style={[styles.groupLabel, { color: palette.muted }]}>
                        {gt("Recent contacts")}
                      </Text>
                      {recentPeople.map(renderUserRow)}
                    </>
                  ) : null}
                  {otherUsers.length > 0 ? (
                    <>
                      {recentPeople.length > 0 ? (
                        <Text style={[styles.groupLabel, { color: palette.muted }]}>
                          {gt("All members")}
                        </Text>
                      ) : null}
                      {otherUsers.map(renderUserRow)}
                    </>
                  ) : null}
                </View>
              )}
              {actionError ? (
                <Text style={[styles.errorText, { color: palette.statusFailed }]}>
                  {actionError}
                </Text>
              ) : null}
            </ScrollView>
          </>
        )}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  agentHero: {
    alignItems: "center",
    paddingTop: 8,
    paddingBottom: 16,
    gap: 10,
  },
  avatarWrap: { position: "relative" },
  shuffleButton: {
    position: "absolute",
    right: -4,
    bottom: -2,
    width: 28,
    height: 28,
    borderRadius: clubMobileRadius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  targetList: { paddingHorizontal: 16, gap: 12 },
  targetRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 12,
    borderRadius: clubMobileRadius.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  targetIcon: {
    width: 40,
    height: 40,
    borderRadius: clubMobileRadius.chip,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
  },
  targetCopy: { flex: 1, minWidth: 0, gap: 2 },
  targetName: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  targetSub: { fontSize: CLUB_FONT_SIZE.label },
  emptyBox: {
    borderRadius: clubMobileRadius.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    alignItems: "center",
    gap: 12,
  },
  centeredBody: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 28,
    gap: 12,
  },
  emptyTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  emptySub: { fontSize: CLUB_FONT_SIZE.label, textAlign: "center", lineHeight: 19 },
  primaryButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 20,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
  },
  primaryButtonText: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  secondaryActionButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryActionText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "500" },
  upgradeBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: clubMobileRadius.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  upgradeBannerText: { flex: 1, fontSize: CLUB_FONT_SIZE.label },
  upgradeBannerAction: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "600" },
  segmentWrap: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8 },
  segmentBar: {
    flexDirection: "row",
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    padding: 4,
    gap: 4,
  },
  segmentItem: {
    flex: 1,
    minHeight: 36,
    borderRadius: clubMobileRadius.compact,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
  },
  segmentText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  panelRoot: { flex: 1 },
  panelScroll: { flex: 1 },
  panelContent: { padding: 16, gap: 12 },
  joinSearchWrap: { paddingHorizontal: 16, paddingTop: 8 },
  sectionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  sectionHeading: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "700" },
  sectionCount: { fontSize: CLUB_FONT_SIZE.caption, fontVariant: ["tabular-nums"] },
  chipRow: { gap: 8, paddingVertical: 2 },
  selectedChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 4,
    paddingLeft: 4,
    paddingRight: 8,
    borderRadius: clubMobileRadius.pill,
    maxWidth: 150,
  },
  chipName: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "500", flexShrink: 1 },
  input: {
    minHeight: 40,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    paddingHorizontal: 12,
    fontSize: CLUB_FONT_SIZE.body,
  },
  textarea: {
    minHeight: 72,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: CLUB_FONT_SIZE.body,
    textAlignVertical: "top",
  },
  pickerBox: {
    borderRadius: clubMobileRadius.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    paddingVertical: 4,
  },
  groupLabel: {
    fontSize: CLUB_FONT_SIZE.caption,
    fontWeight: "600",
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 4,
  },
  memberRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  memberMeta: { flex: 1, minWidth: 0, gap: 2 },
  memberNameRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  memberName: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600", flexShrink: 1 },
  memberId: { fontSize: CLUB_FONT_SIZE.caption },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: clubMobileRadius.pill,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  pickerStatus: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 18,
  },
  pickerStatusText: { fontSize: CLUB_FONT_SIZE.label },
  pickerEmpty: { textAlign: "center", fontSize: CLUB_FONT_SIZE.footnote, paddingVertical: 18 },
  moreHint: {
    textAlign: "center",
    fontSize: CLUB_FONT_SIZE.caption,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  settingsDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
    gap: 10,
  },
  addPurposeBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    alignSelf: "flex-start",
    paddingVertical: 2,
  },
  linkText: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "500" },
  publicCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderRadius: clubMobileRadius.card,
    borderCurve: "continuous",
    padding: 12,
  },
  publicTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  publicSub: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 17 },
  publicRoomRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 12,
    borderRadius: clubMobileRadius.card,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  publicResults: { gap: 8 },
  publicInboxResults: { gap: 8, paddingHorizontal: 16, paddingVertical: 8 },
  publicInitial: {
    width: 40,
    height: 40,
    borderRadius: clubMobileRadius.chip,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
  },
  joinBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: clubMobileRadius.chip,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
  },
  joinBtnText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  footerBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  footerHint: { flex: 1, fontSize: CLUB_FONT_SIZE.caption },
  submitBtn: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 16,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
  },
  submitBtnText: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  errorText: { fontSize: CLUB_FONT_SIZE.label },
});
