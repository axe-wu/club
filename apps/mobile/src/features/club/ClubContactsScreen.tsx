import { clubNameMatcher } from "@t3tools/client-runtime/club-hub-mentions";
import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { clubMemberIdentifier } from "@t3tools/client-runtime/club-member-identifier";
import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  ClubAgent,
  EnvironmentId,
  HubAgent,
  HubCreateRoomInput,
  HubUser,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, View, type ScrollViewProps } from "react-native";
import { usePaneRole } from "../../components/ui/Pane";
import { ClubNativeText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { SearchField, searchFieldHeight } from "../../components/ui/SearchField";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { environmentServerConfigsAtom } from "../../state/server";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useWorkspaceState } from "../../state/workspace";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "../home/home-route-visibility";
import { ClubAgentBadge } from "./ClubAgentBadge";
import { ClubAvatar } from "./ClubAvatarView";
import { ClubAddAgentModal } from "./ClubConversationModals";
import { ClubCompactTabHeader } from "./ClubCompactTabHeader";
import { useClubGlobalConnectionLabel } from "./clubConnectionStatus";
import { clubCompactTabHeaderOptions } from "./clubHeader";
import { createClubHubRoom, searchClubHubAgents, searchClubHubUsers } from "./clubHubClient";
import { useClubAccountAuth } from "./clubAccountAuth";
import { clubMobileRadius, useClubMobilePalette } from "./clubTheme";

function ContactsScrollView(props: ScrollViewProps) {
  const palette = useClubMobilePalette();
  return <NativeScrollView {...props} style={[props.style, { backgroundColor: palette.canvas }]} />;
}

function renderContactsScrollView(props: ScrollViewProps) {
  return <ContactsScrollView {...props} />;
}

type ContactListItem =
  | { readonly kind: "section"; readonly key: string; readonly title: string }
  | {
      readonly kind: "agent";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly agentId: string;
      readonly agent: ClubAgent;
      readonly thread: EnvironmentThreadShell | undefined;
    }
  | {
      readonly kind: "colleague_agent";
      readonly key: string;
      readonly agent: HubAgent;
      readonly ownerName: string | null;
    }
  | {
      readonly kind: "person";
      readonly key: string;
      readonly user: HubUser;
    };

export function ClubContactsScreen() {
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const palette = useClubMobilePalette();
  const gt = useGT();
  const visible = useHomeRouteVisible();
  const threads = useAtomValueWhileVisible(steadyNavigationThreadShellsAtom, visible);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const { environments, state } = useWorkspaceState();
  const clubAccount = useClubAccountAuth();
  const currentUserId = clubAccount.session?.user.id ?? null;
  const [query, setQuery] = useState("");
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [people, setPeople] = useState<readonly HubUser[]>([]);
  const [knownUsersById, setKnownUsersById] = useState<ReadonlyMap<string, HubUser>>(
    () => new Map(),
  );
  const [colleagueAgents, setColleagueAgents] = useState<readonly HubAgent[]>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Hub team member & agent directory for Contacts when Club is signed in
  useEffect(() => {
    if (!clubAccount.session || !visible) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void Promise.all([
        searchClubHubUsers({ q: query.trim(), limit: 50 }).catch(() => null),
        searchClubHubAgents({ q: query.trim(), limit: 50 }).catch(() => null),
      ])
        .then(([users, hubAgents]) => {
          if (!cancelled) {
            if (users !== null) {
              const filtered = users.filter((user) => user.id !== currentUserId);
              setPeople(filtered);
              setKnownUsersById((prev) => {
                if (filtered.length === 0) return prev;
                const next = new Map(prev);
                for (const user of filtered) next.set(user.id, user);
                return next;
              });
            }
            if (hubAgents !== null) {
              setColleagueAgents(
                hubAgents.filter(
                  (agent) => agent.ownerUserId !== currentUserId && agent.mentionable,
                ),
              );
            }
          }
        })
        .catch(() => {});
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [clubAccount.session, visible, query, currentUserId]);

  const openAgentProfile = (
    environmentId: EnvironmentId,
    agentId: string,
    agent: ClubAgent,
    thread: EnvironmentThreadShell | undefined,
  ) => {
    if (agent.setupStep && agent.setupStep !== "done") {
      selectDetail({ name: "ClubAgentSetup", params: { environmentId, agentId } });
      return;
    }
    selectDetail({
      name: "ClubAgentProfile",
      params: { environmentId, agentId, ...(thread ? { threadId: thread.id } : {}) },
    });
  };

  const openDm = async (
    key: string,
    input: Extract<HubCreateRoomInput, { kind: "dm_human" | "dm_agent" }>,
  ) => {
    if (openingKey === key) return;
    setOpeningKey(key);
    try {
      const room = await createClubHubRoom(input);
      selectDetail({ name: "ClubHubRoom", params: { roomId: room.id } });
    } catch (error) {
      Dialog.alert(
        gt("Couldn't start a direct message"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setOpeningKey((current) => (current === key ? null : current));
  };

  const agentEntries = useMemo(() => {
    const enabledEnvIds = new Set(
      environments.filter((entry) => entry.isEnabled).map((entry) => entry.environmentId),
    );
    const dmByEnvAgent = new Map<string, (typeof threads)[number]>();
    for (const thread of threads) {
      if (thread.deletedAt || thread.club?.kind !== "dm" || !thread.club.agentId) continue;
      const key = `${thread.environmentId}:${thread.club.agentId}`;
      if (!dmByEnvAgent.has(key)) dmByEnvAgent.set(key, thread);
    }
    const result = [];
    for (const [environmentId, config] of configs.entries()) {
      if (!enabledEnvIds.has(environmentId)) continue;
      for (const [agentId, agent] of Object.entries(config.settings.clubAgents)) {
        result.push({
          key: `agent:${environmentId}:${agentId}`,
          environmentId,
          agentId,
          agent,
          thread: dmByEnvAgent.get(`${environmentId}:${agentId}`),
        });
      }
    }
    return result;
  }, [configs, threads, environments]);

  const displayed = useMemo<readonly ContactListItem[]>(() => {
    const search = query.trim().toLocaleLowerCase();
    const matchesName = clubNameMatcher(search);
    const filteredAgents = agentEntries
      .filter(
        (entry) =>
          matchesName(entry.agent.name) ||
          entry.agent.description.toLocaleLowerCase().includes(search),
      )
      .sort((left, right) => left.agent.name.localeCompare(right.agent.name, "zh-CN"));

    const filteredPeople = clubAccount.session
      ? people
          .filter(
            (user) =>
              matchesName(user.name) ||
              user.account.toLocaleLowerCase().includes(search) ||
              user.id.toLowerCase() === search ||
              user.memberId?.toLowerCase() === search ||
              user.employeeCode?.toLowerCase() === search,
          )
          .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"))
      : [];

    const peopleById = new Map(knownUsersById);
    for (const user of people) peopleById.set(user.id, user);
    const filteredColleagueAgents = clubAccount.session
      ? colleagueAgents
          .filter(
            (agent) =>
              matchesName(agent.name) ||
              agent.description.toLocaleLowerCase().includes(search) ||
              matchesName(peopleById.get(agent.ownerUserId)?.name ?? ""),
          )
          .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"))
      : [];

    const items: ContactListItem[] = [];
    if (filteredAgents.length > 0) {
      items.push({
        kind: "section",
        key: "section:agents",
        title: gt("Agents {count}", { count: filteredAgents.length }),
      });
      for (const entry of filteredAgents) {
        items.push({ kind: "agent", ...entry });
      }
    }
    if (filteredColleagueAgents.length > 0) {
      items.push({
        kind: "section",
        key: "section:colleague-agents",
        title: gt("Team Agents {count}", { count: filteredColleagueAgents.length }),
      });
      for (const agent of filteredColleagueAgents) {
        items.push({
          kind: "colleague_agent",
          key: `colleague-agent:${agent.id}`,
          agent,
          ownerName: peopleById.get(agent.ownerUserId)?.name ?? null,
        });
      }
    }
    if (filteredPeople.length > 0) {
      items.push({
        kind: "section",
        key: "section:people",
        title: gt("Members {count}", { count: filteredPeople.length }),
      });
      for (const user of filteredPeople) {
        items.push({ kind: "person", key: `person:${user.id}`, user });
      }
    }
    return items;
  }, [agentEntries, colleagueAgents, knownUsersById, people, clubAccount.session, query, gt]);

  const paneRole = usePaneRole();
  const { scale: controlScale } = useAndroidControlSizing();
  const roundAddSize = searchFieldHeight(controlScale);
  const inCompactHeader = Platform.OS === "android" || paneRole === "sidebar";
  const addButton = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Add agent")}
      onPress={() => setAddAgentOpen(true)}
      style={[
        styles.toolbarAction,
        inCompactHeader
          ? [
              styles.roundAddButton,
              {
                width: roundAddSize,
                height: roundAddSize,
                minWidth: roundAddSize,
                minHeight: roundAddSize,
                backgroundColor: palette.surfaceRaised,
              },
            ]
          : null,
      ]}
    >
      <SymbolView name="plus" size={17} tintColor={palette.ink} />
    </Pressable>
  );

  const connectionStatusLabel = useClubGlobalConnectionLabel();
  return (
    <View style={[styles.screen, { backgroundColor: palette.canvas }]}>
      <NativeStackScreenOptions
        optionsVersion={[palette.canvas, palette.ink, connectionStatusLabel, gt]}
        options={clubCompactTabHeaderOptions({
          identifier: "club-contacts-title",
          title: gt("Contacts"),
          statusLabel: connectionStatusLabel,
          palette,
          rightItems: () => [
            {
              type: "button",
              identifier: "club-contacts-add",
              label: "",
              accessibilityLabel: gt("Add agent"),
              icon: { type: "sfSymbol", name: "plus" },
              onPress: () => setAddAgentOpen(true),
            },
          ],
        })}
      />
      <ClubCompactTabHeader
        title={gt("Contacts")}
        statusLabel={connectionStatusLabel}
        palette={palette}
        right={addButton}
      />
      <LegendList
        testID="club-ios-contacts"
        data={displayed}
        keyExtractor={(entry) => entry.key}
        estimatedItemSize={60}
        renderScrollComponent={renderContactsScrollView}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View style={styles.header}>
            <SearchField
              autoFocus={false}
              className="w-full"
              accessibilityLabel={gt("Search agents or members")}
              placeholder={gt("Search agents or members")}
              value={query}
              onChangeText={setQuery}
            />
          </View>
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={[styles.title, { color: palette.ink }]}>
              {query.trim()
                ? gt("No matching contacts")
                : state.isLoadingConnections
                  ? gt("Syncing…")
                  : gt("No agents yet")}
            </Text>
          </View>
        }
        renderItem={({ item }) => {
          if (item.kind === "section") {
            return (
              <Text style={[styles.sectionTitle, { color: palette.muted }]}>{item.title}</Text>
            );
          }

          if (item.kind === "colleague_agent") {
            const isOpening = openingKey === item.key;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("{name}, agent", { name: item.agent.name })}
                disabled={isOpening}
                onPress={() => void openDm(item.key, { kind: "dm_agent", agentId: item.agent.id })}
                style={({ pressed }) => [
                  styles.contactRow,
                  { backgroundColor: pressed ? palette.surfaceOverlay : palette.canvas },
                ]}
              >
                <ClubAvatar
                  environmentId={null}
                  avatarId={item.agent.id}
                  avatarUrl={item.agent.avatarUrl ?? null}
                  name={item.agent.name}
                  size={44}
                  fontSize={18}
                />
                <View style={styles.nameRow}>
                  <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                    {item.agent.name}
                  </Text>
                  <ClubAgentBadge />
                  {isOpening ? (
                    <Text style={[styles.statusMeta, { color: palette.muted }]}>
                      {gt("Opening…")}
                    </Text>
                  ) : item.ownerName ? (
                    <Text numberOfLines={1} style={[styles.statusMeta, { color: palette.muted }]}>
                      {item.ownerName}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            );
          }

          if (item.kind === "person") {
            const isOpening = openingKey === item.key;
            const identifier = clubMemberIdentifier(item.user);
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.user.name}
                disabled={isOpening}
                onPress={() =>
                  void openDm(item.key, { kind: "dm_human", peerUserId: item.user.id })
                }
                style={({ pressed }) => [
                  styles.contactRow,
                  { backgroundColor: pressed ? palette.surfaceOverlay : palette.canvas },
                ]}
              >
                <ClubAvatar
                  environmentId={null}
                  avatarId={item.user.id}
                  avatarUrl={item.user.avatarUrl ?? null}
                  name={item.user.name}
                  size={44}
                  fontSize={18}
                />
                <View style={styles.nameRow}>
                  <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                    {item.user.name}
                  </Text>
                  {isOpening ? (
                    <Text style={[styles.statusMeta, { color: palette.muted }]}>
                      {gt("Opening…")}
                    </Text>
                  ) : identifier ? (
                    <Text numberOfLines={1} style={[styles.statusMeta, { color: palette.muted }]}>
                      {identifier.kind === "employeeCode"
                        ? gt("Employee number: {code}", { code: identifier.value })
                        : gt("Member ID: {id}", { id: identifier.value })}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            );
          }

          const thread = item.thread;
          const connected = environments.some(
            (environment) =>
              environment.environmentId === item.environmentId &&
              environment.connectionState === "connected",
          );
          const needsSetup = Boolean(item.agent.setupStep && item.agent.setupStep !== "done");
          const isWorking = connected && thread?.runtime?.status === "running";
          const runtime =
            thread?.runtime?.providerName ??
            configs
              .get(item.environmentId)
              ?.providers.find(
                (provider) => provider.instanceId === item.agent.modelSelection?.instanceId,
              )?.driver;
          const hasProviderIcon =
            runtime === "antigravity" ||
            runtime === "claudeAgent" ||
            getProviderClient(runtime)?.icon != null;
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("{name}, agent", { name: item.agent.name })}
              onPress={() => openAgentProfile(item.environmentId, item.agentId, item.agent, thread)}
              style={({ pressed }) => [
                styles.contactRow,
                { backgroundColor: pressed ? palette.surfaceOverlay : palette.canvas },
              ]}
            >
              <View style={styles.avatarSlot}>
                <ClubAvatar
                  environmentId={item.environmentId}
                  avatarId={item.agentId}
                  avatarUrl={item.agent.avatarUrl ?? null}
                  name={item.agent.name}
                  size={44}
                  fontSize={18}
                />
                {connected ? (
                  <View
                    style={[
                      styles.presence,
                      {
                        backgroundColor: isWorking ? palette.statusRunning : palette.statusDone,
                        borderColor: palette.canvas,
                      },
                    ]}
                  />
                ) : null}
              </View>
              <View style={styles.nameRow}>
                <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                  {item.agent.name}
                </Text>
                <ClubAgentBadge />
                {hasProviderIcon ? <ProviderIcon provider={runtime} size={14} /> : null}
                {needsSetup ? (
                  <Text style={[styles.statusMeta, { color: palette.muted }]}>
                    {gt("Needs setup")}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          );
        }}
      />

      <ClubAddAgentModal
        visible={addAgentOpen}
        onClose={() => setAddAgentOpen(false)}
        onOpenComputers={() => {
          setAddAgentOpen(false);
          navigation.dispatch(StackActions.push("SettingsEnvironments"));
        }}
        onCreated={(environmentId, agentId) => {
          setAddAgentOpen(false);
          selectDetail({ name: "ClubAgentSetup", params: { environmentId, agentId } });
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  list: { paddingBottom: 92 },
  toolbarAction: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  roundAddButton: {
    borderRadius: clubMobileRadius.pill,
  },
  header: { paddingHorizontal: 16, paddingBottom: 6 },
  sectionTitle: {
    fontSize: CLUB_FONT_SIZE.label,
    lineHeight: 18,
    fontWeight: "600",
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 4,
  },
  empty: { minHeight: 220, alignItems: "center", justifyContent: "center" },
  title: { fontSize: CLUB_FONT_SIZE.body, lineHeight: 22, fontWeight: "600", flexShrink: 1 },
  contactRow: {
    minHeight: 60,
    paddingHorizontal: 16,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  avatarSlot: { width: 44, height: 44, flexShrink: 0 },
  presence: {
    position: "absolute",
    width: 11,
    height: 11,
    borderRadius: 5.5,
    borderWidth: 1.5,
    right: 0,
    bottom: 0,
  },
  nameRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  statusMeta: { fontSize: CLUB_FONT_SIZE.label, lineHeight: 18, flexShrink: 0 },
});
