import { useAtomValue } from "@effect/atom-react";
import {
  buildClubForwardSections,
  clubForwardTargetKey,
  describeClubForwardPayload,
  type ClubForwardBatchResult,
  type ClubForwardCandidate,
  type ClubForwardOwnAgentSource,
  type ClubForwardPayload,
  type ClubForwardSectionKind,
  type ClubForwardTarget,
} from "@t3tools/client-runtime/club-forward";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type HubUser,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { SearchField } from "../../components/ui/SearchField";
import { Sheet } from "../../components/ui/Sheet";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useWorkspaceState } from "../../state/workspace";
import { ClubAvatar } from "./ClubAvatarView";
import { ClubGroupAvatar } from "./ClubGroupAvatar";
import { searchClubHubUsers, useClubHubRooms, useClubHubState } from "./clubHubClient";
import { ClubNativeText as Text, ClubTextInput as TextInput } from "./ClubText";
import { clubMobileRadius, useClubMobilePalette } from "./clubTheme";
import { CLUB_FONT_SIZE } from "./clubType";

export interface ClubForwardModalProps {
  readonly visible: boolean;
  readonly payload: ClubForwardPayload | null;
  readonly onClose: () => void;
  readonly onSend: (input: {
    readonly targets: ReadonlyArray<ClubForwardTarget>;
    readonly note: string;
    readonly payload: ClubForwardPayload;
  }) => Promise<ClubForwardBatchResult | void>;
}

/**
 * Unified single-page Mobile Forward modal covering Recent chats / My Agents / Groups / Colleagues,
 * with sticky bottom selection summary, clickable preview, note input, and Send confirmation.
 */
export function ClubForwardModal({ visible, payload, onClose, onSend }: ClubForwardModalProps) {
  if (!visible || !payload) return null;
  return <ClubForwardModalBody payload={payload} onClose={onClose} onSend={onSend} />;
}

function ClubForwardModalBody({
  payload,
  onClose,
  onSend,
}: {
  readonly payload: ClubForwardPayload;
  readonly onClose: () => void;
  readonly onSend: ClubForwardModalProps["onSend"];
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const hubState = useClubHubState();
  const rooms = useClubHubRooms();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const { environments } = useWorkspaceState();
  const operableIds = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const messagesOnly = payload.kind === "messages";
  const writableIds = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);

  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ClubForwardTarget[]>([]);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [users, setUsers] = useState<readonly HubUser[]>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queries Hub colleague directory while the forward sheet is open
  useEffect(() => {
    if (hubState.status !== "connected") return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchClubHubUsers({ q: query.trim(), limit: 52 })
        .then((fetched) => {
          if (!cancelled) setUsers(fetched);
        })
        .catch(() => {});
    }, 160);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [hubState.status, query]);

  const ownAgents = useMemo<ReadonlyArray<ClubForwardOwnAgentSource>>(() => {
    const dmLastActive = new Map<string, number>();
    for (const thread of threads) {
      if (thread.club?.kind !== "dm" || thread.deletedAt || thread.linkOrigin !== null) continue;
      const key = `${thread.environmentId}:${thread.club.agentId}`;
      const ms = Date.parse(thread.updatedAt);
      if (Number.isFinite(ms) && ms > (dmLastActive.get(key) ?? 0)) {
        dmLastActive.set(key, ms);
      }
    }
    const entries: ClubForwardOwnAgentSource[] = [];
    for (const [environmentId, config] of configs) {
      if (!writableIds.has(environmentId) || (messagesOnly && !operableIds.has(environmentId)))
        continue;
      const env = environments.find((item) => item.environmentId === environmentId);
      const label = env?.environmentLabel;
      for (const [agentId, agent] of Object.entries(config.settings.clubAgents)) {
        if (
          !agent.modelSelection ||
          (messagesOnly && agent.setupStep && agent.setupStep !== "done")
        )
          continue;
        const lastActiveAtMs = dmLastActive.get(`${environmentId}:${agentId}`);
        entries.push({
          environmentId,
          agentId,
          agent,
          ...(label ? { environmentLabel: label } : {}),
          ...(lastActiveAtMs !== undefined ? { lastActiveAtMs } : {}),
        });
      }
    }
    return entries;
  }, [messagesOnly, operableIds, configs, threads, environments, writableIds]);

  const roomsById = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms]);
  const selectedKeys = useMemo(
    () => new Set(selected.map((target) => clubForwardTargetKey(target))),
    [selected],
  );

  const sections = useMemo(
    () =>
      buildClubForwardSections({
        rooms,
        users,
        ownAgents,
        currentUserId: hubState.userId,
        query,
      }),
    [rooms, users, ownAgents, hubState.userId, query],
  );

  const summary = payload ? describeClubForwardPayload(payload) : null;

  const sectionLabel = (kind: ClubForwardSectionKind): string => {
    switch (kind) {
      case "recent":
        return gt("Recent chats");
      case "own_agent":
        return gt("My Agents");
      case "group":
        return gt("Groups");
      case "colleague":
        return gt("Colleagues");
    }
  };

  const toggleCandidate = (candidate: ClubForwardCandidate) => {
    if (sending) return;
    void Haptics.selectionAsync().catch(() => {});
    setError(null);
    if (selectedKeys.has(candidate.key)) {
      setSelected((prev) => prev.filter((item) => clubForwardTargetKey(item) !== candidate.key));
    } else {
      setSelected((prev) => [...prev, candidate.target]);
    }
  };

  const handleSend = async () => {
    if (selected.length === 0 || sending) return;
    setSending(true);
    setError(null);
    let result: ClubForwardBatchResult | void = undefined;
    let sendError: unknown = null;
    let threw = false;
    try {
      result = await onSend({ targets: selected, note: note.trim(), payload });
    } catch (reason) {
      threw = true;
      sendError = reason;
    }
    setSending(false);
    if (threw) {
      setError(sendError instanceof Error ? sendError.message : gt("Couldn't forward"));
      return;
    }
    if (result && result.failed.length > 0) {
      const failedNames = result.failed.map((item) => `${item.name}（${item.error ?? "失败"}）`);
      if (result.succeeded.length > 0) {
        const failedKeys = new Set(result.failed.map((item) => item.key));
        setSelected((prev) => prev.filter((item) => failedKeys.has(clubForwardTargetKey(item))));
      }
      setError(failedNames.join("、"));
      return;
    }
    onClose();
  };

  return (
    <Sheet
      title={gt("Forward")}
      headerMode="inline"
      initialDetent={0.88}
      dismissDisabled={sending}
      avoidsKeyboard
      onClose={onClose}
    >
      {/* Search input */}
      <View style={styles.searchWrap}>
        <SearchField
          autoFocus={false}
          className="w-full"
          accessibilityLabel={gt("Search")}
          placeholder={gt("Search")}
          value={query}
          onChangeText={setQuery}
        />
      </View>

      {/* Recipient list */}
      <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
        {sections.length === 0 ? (
          <Text style={[styles.emptyText, { color: palette.muted }]}>
            {query.trim() ? gt("No matching recipients") : gt("No recipients available")}
          </Text>
        ) : (
          sections.map((section) => (
            <View key={section.kind} style={styles.section}>
              <Text style={[styles.sectionTitle, { color: palette.muted }]}>
                {sectionLabel(section.kind)}
              </Text>
              {section.items.map((candidate) => {
                const checked = selectedKeys.has(candidate.key);
                const groupRoom =
                  candidate.target.kind === "room"
                    ? roomsById.get(candidate.target.roomId)
                    : undefined;
                return (
                  <Pressable
                    key={candidate.key}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked }}
                    onPress={() => toggleCandidate(candidate)}
                    style={({ pressed }) => [
                      styles.row,
                      {
                        backgroundColor: pressed ? palette.surfaceOverlay : "transparent",
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.radioCircle,
                        {
                          borderColor: checked ? palette.unread : palette.muted,
                          backgroundColor: checked ? palette.unread : "transparent",
                        },
                      ]}
                    >
                      {checked ? (
                        <SymbolView name="checkmark" size={11} tintColor={palette.onStatus} />
                      ) : null}
                    </View>
                    {candidate.target.kind === "room" && groupRoom ? (
                      <ClubGroupAvatar members={groupRoom.members} size={36} />
                    ) : (
                      <ClubAvatar
                        environmentId={
                          candidate.target.kind === "own_agent"
                            ? candidate.target.environmentId
                            : null
                        }
                        avatarId={candidate.key}
                        name={candidate.title}
                        avatarUrl={
                          candidate.target.kind === "room"
                            ? null
                            : (candidate.target.avatarUrl ?? null)
                        }
                        size={36}
                      />
                    )}
                    <View style={styles.rowText}>
                      <View style={styles.rowTitleLine}>
                        <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                          {candidate.title}
                        </Text>
                        {candidate.memberCount !== undefined ? (
                          <Text style={[styles.rowMeta, { color: palette.muted }]}>
                            ({candidate.memberCount})
                          </Text>
                        ) : null}
                        {candidate.target.kind === "own_agent" ? (
                          <Text style={[styles.agentTag, { color: palette.unread }]}>Agent</Text>
                        ) : null}
                      </View>
                      {candidate.subtitle ? (
                        <Text
                          numberOfLines={1}
                          style={[styles.rowSubtitle, { color: palette.muted }]}
                        >
                          {candidate.subtitle}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ))
        )}
      </ScrollView>

      {/* Sticky bottom preview + note + send confirmation bar */}
      <View
        style={[
          styles.footer,
          {
            backgroundColor: palette.surface,
            borderTopColor: palette.hair,
            paddingBottom: Math.max(12, insets.bottom),
          },
        ]}
      >
        {summary ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              Dialog.alert(
                `[${summary.kindLabel}] ${summary.title}`,
                summary.subtitle ?? summary.fallbackText,
              );
            }}
            style={[styles.previewRow, { backgroundColor: palette.surfaceRaised }]}
          >
            <Text numberOfLines={1} style={[styles.previewText, { color: palette.ink }]}>
              [{summary.kindLabel}] {summary.title}
            </Text>
            <SymbolView name="chevron.right" size={12} tintColor={palette.muted} />
          </Pressable>
        ) : null}

        <TextInput
          value={note}
          onChangeText={setNote}
          placeholder={gt("Attach a message")}
          placeholderTextColor={palette.muted}
          editable={!sending}
          style={[
            styles.noteInput,
            {
              color: palette.ink,
              backgroundColor: palette.surfaceRaised,
              borderColor: palette.hair,
            },
          ]}
        />

        {error ? (
          <Text style={[styles.errorText, { color: palette.statusFailed }]}>{error}</Text>
        ) : null}

        <View style={styles.footerActions}>
          <Text style={[styles.selectedSummary, { color: palette.muted }]}>
            {gt("{count} selected", { count: selected.length })}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={selected.length === 0 || sending}
            onPress={() => void handleSend()}
            style={[
              styles.sendButton,
              {
                backgroundColor:
                  selected.length === 0 || sending ? palette.surfaceRaised : palette.unread,
              },
            ]}
          >
            {sending ? (
              <ActivityIndicator size="small" color={palette.onStatus} />
            ) : (
              <Text
                style={[
                  styles.sendButtonText,
                  { color: selected.length === 0 ? palette.muted : palette.onStatus },
                ]}
              >
                {selected.length > 1
                  ? gt("Send ({count})", { count: selected.length })
                  : gt("Send")}
              </Text>
            )}
          </Pressable>
        </View>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  searchWrap: { paddingHorizontal: 16, paddingBottom: 10 },
  list: { flex: 1 },
  emptyText: { textAlign: "center", paddingVertical: 40, fontSize: CLUB_FONT_SIZE.footnote },
  section: { paddingHorizontal: 12, paddingBottom: 8 },
  sectionTitle: {
    fontSize: CLUB_FONT_SIZE.caption,
    fontWeight: "600",
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
  },
  radioCircle: {
    width: 20,
    height: 20,
    borderRadius: clubMobileRadius.pill,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  rowTitleLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  rowTitle: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "500", flexShrink: 1 },
  rowMeta: { fontSize: CLUB_FONT_SIZE.caption },
  agentTag: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  rowSubtitle: { fontSize: CLUB_FONT_SIZE.caption },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 8,
  },
  previewRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderRadius: clubMobileRadius.compact,
    borderCurve: "continuous",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  previewText: { flex: 1, fontSize: CLUB_FONT_SIZE.footnote },
  noteInput: {
    height: 40,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: CLUB_FONT_SIZE.body,
  },
  errorText: { fontSize: CLUB_FONT_SIZE.caption },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: 2,
  },
  selectedSummary: { fontSize: CLUB_FONT_SIZE.footnote },
  sendButton: {
    minWidth: 88,
    height: 36,
    borderRadius: 10,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  sendButtonText: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
});
