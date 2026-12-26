import type { EnvironmentId } from "@t3tools/contracts";
import type { ClubMentionOption } from "@t3tools/shared/clubComposerMentions";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Sheet } from "../../components/ui/Sheet";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { ClubAvatar } from "./ClubAvatarView";
import { clubMobileRadius, useClubMobilePalette } from "./clubTheme";

interface ClubRecipientsSheetProps {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId;
  readonly options: ReadonlyArray<ClubMentionOption>;
  readonly memberIds: ReadonlyArray<string>;
  readonly primaryAgentId?: string | undefined;
  readonly workingAgentIds?: ReadonlySet<string> | undefined;
  readonly selected: ReadonlyArray<string>;
  readonly mode: "manage" | "invite";
  readonly onSelectMember: (agentId: string) => void;
  readonly onToggleMulti: (agentId: string) => void;
  readonly onInvite: (agentId: string) => void;
  readonly onClose: () => void;
}

function ClubRecipientsSheet(props: ClubRecipientsSheetProps) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();

  const memberSet = new Set(props.memberIds);
  const memberOptions = props.memberIds.flatMap((id) => {
    const entry = props.options.find(([candidate]) => candidate === id);
    return entry ? [entry] : [];
  });
  const inviteOptions = props.options.filter(([id]) => !memberSet.has(id));
  const title =
    props.mode === "invite"
      ? gt("Bring in a collaborating Agent")
      : gt("Choose which Agents get the message");
  const hint =
    props.mode === "invite"
      ? gt("Your next message goes to the selected Agent. The task owner doesn't change.")
      : gt("Pick one or more recipients. The selection stays after sending until you change it.");

  const renderRow = (
    entry: ClubMentionOption,
    index: number,
    total: number,
    section: "member" | "invite",
  ) => {
    const [id, agent] = entry;
    const checked = props.selected.includes(id);
    const isPrimary = id === props.primaryAgentId;
    const isWorking = props.workingAgentIds?.has(id) === true;
    return (
      <Pressable
        key={id}
        testID={`club-recipient-option-${id}`}
        accessibilityRole="button"
        accessibilityState={{ selected: checked }}
        onPress={() => {
          void Haptics.selectionAsync();
          if (props.mode === "invite") {
            if (section === "invite") {
              props.onInvite(id);
            } else {
              props.onSelectMember(id);
            }
            props.onClose();
            return;
          }
          props.onToggleMulti(id);
        }}
        style={({ pressed }) => [
          styles.optionRow,
          {
            borderBottomWidth: index === total - 1 ? 0 : StyleSheet.hairlineWidth,
            borderBottomColor: palette.hair,
            backgroundColor: pressed
              ? palette.surfaceOverlay
              : checked
                ? palette.surfaceRaised
                : "transparent",
          },
        ]}
      >
        <View style={styles.optionAvatarWrap}>
          <ClubAvatar
            environmentId={props.environmentId}
            avatarId={id}
            avatarUrl={agent.avatarUrl}
            name={agent.name}
            size={28}
          />
          {isWorking ? (
            <View
              style={[
                styles.workingDot,
                { backgroundColor: palette.statusRunning, borderColor: palette.surface },
              ]}
            />
          ) : null}
        </View>
        <View style={styles.optionInfo}>
          <View style={styles.optionNameRow}>
            <Text numberOfLines={1} style={[styles.optionName, { color: palette.ink }]}>
              {agent.name}
            </Text>
            {isPrimary ? (
              <View style={[styles.roleBadge, { backgroundColor: palette.surfaceRaised }]}>
                <Text
                  allowFontScaling={false}
                  style={[styles.roleBadgeText, { color: palette.muted }]}
                >
                  <T>Owner</T>
                </Text>
              </View>
            ) : null}
          </View>
          {isWorking ? (
            <Text
              allowFontScaling={false}
              style={[styles.optionSub, { color: palette.statusRunning }]}
            >
              <T>Running</T>
            </Text>
          ) : null}
        </View>
        {checked ? (
          <SymbolView name="checkmark" size={15} tintColor={palette.statusDone} />
        ) : section === "invite" ? (
          <Text
            allowFontScaling={false}
            style={[styles.inviteTag, { color: palette.statusRunning }]}
          >
            <T>Join</T>
          </Text>
        ) : null}
      </Pressable>
    );
  };

  if (!props.visible) return null;

  return (
    <Sheet title={title} headerMode="inline" initialDetent={0.58} onClose={props.onClose}>
      <Text style={[styles.sheetHint, { color: palette.muted }]}>{hint}</Text>
      <ScrollView
        style={styles.sheetList}
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) }}
        bounces={false}
      >
        {memberOptions.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionLabel, { color: palette.muted }]}>
              <T>Current task members</T>
            </Text>
            {memberOptions.map((entry, index) =>
              renderRow(entry, index, memberOptions.length, "member"),
            )}
          </View>
        ) : null}
        {inviteOptions.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionLabel, { color: palette.muted }]}>
              <T>Bring in other Agents</T>
            </Text>
            {inviteOptions.map((entry, index) =>
              renderRow(entry, index, inviteOptions.length, "invite"),
            )}
          </View>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

export function ClubRecipientsControl(props: {
  readonly environmentId: EnvironmentId;
  readonly options: ReadonlyArray<ClubMentionOption>;
  readonly memberIds?: ReadonlyArray<string> | undefined;
  readonly primaryAgentId?: string | undefined;
  readonly workingAgentIds?: ReadonlySet<string> | undefined;
  readonly selected: ReadonlyArray<string>;
  readonly explicit: ReadonlyArray<string>;
  readonly disabled?: boolean;
  readonly onSelectSingle?: (agentId: string) => void;
  readonly onInvite?: (agentId: string) => void;
  readonly onToggle: (agentId: string) => void;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const [open, setOpen] = useState(false);

  if (props.options.length === 0) return null;

  const recipients = props.selected.flatMap((id) => {
    const entry = props.options.find(([candidate]) => candidate === id);
    return entry ? [entry] : [];
  });
  const visibleRecipients = recipients.slice(0, 4);
  const overflowCount = Math.max(0, recipients.length - visibleRecipients.length);
  const memberIds = props.memberIds ?? [
    ...(props.primaryAgentId ? [props.primaryAgentId] : []),
    ...props.selected.filter((id) => id !== props.primaryAgentId),
  ];

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          recipients.length > 0
            ? gt("Choose which Agents get the message, current: {names}", {
                names: recipients
                  .map(([, agent]) => agent.name)
                  .join(gt(", ", { $context: "separator between names" })),
              })
            : gt("Choose which Agents get the message")
        }
        disabled={props.disabled}
        hitSlop={
          Platform.OS === "android"
            ? { top: 8, bottom: 8, left: 4, right: 4 }
            : { top: 6, bottom: 6, left: 4, right: 4 }
        }
        onPress={() => {
          void Haptics.selectionAsync();
          Keyboard.dismiss();
          setOpen(true);
        }}
        style={({ pressed }) => [
          styles.pill,
          {
            backgroundColor: palette.surfaceRaised,
            opacity: props.disabled ? 0.45 : pressed ? 0.72 : 1,
          },
        ]}
      >
        <Text
          allowFontScaling={false}
          style={[
            styles.atGlyph,
            { color: props.explicit.length > 0 ? palette.statusRunning : palette.ink },
          ]}
        >
          @
        </Text>
        {visibleRecipients.map(([id, agent]) => (
          <ClubAvatar
            key={id}
            environmentId={props.environmentId}
            avatarId={id}
            avatarUrl={agent.avatarUrl}
            name={agent.name}
            size={20}
            fontSize={10}
          />
        ))}
        {overflowCount > 0 ? (
          <Text allowFontScaling={false} style={[styles.overflow, { color: palette.muted }]}>
            {`+${overflowCount}`}
          </Text>
        ) : null}
      </Pressable>

      <ClubRecipientsSheet
        visible={open}
        environmentId={props.environmentId}
        options={props.options}
        memberIds={memberIds}
        primaryAgentId={props.primaryAgentId}
        workingAgentIds={props.workingAgentIds}
        selected={props.selected}
        mode="manage"
        onSelectMember={props.onSelectSingle ?? props.onToggle}
        onToggleMulti={props.onToggle}
        onInvite={props.onInvite ?? props.onToggle}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

const styles = StyleSheet.create({
  pill: {
    height: 32,
    borderRadius: 16,
    paddingHorizontal: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  atGlyph: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 18,
    fontWeight: "600",
  },
  overflow: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.micro,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  sheetHint: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 18,
    paddingHorizontal: 16,
    paddingBottom: 6,
  },
  sheetList: {
    flexShrink: 1,
    paddingHorizontal: 8,
    paddingTop: 4,
  },
  sectionBlock: {
    marginBottom: 8,
  },
  sectionLabel: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.caption,
    fontWeight: "500",
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 4,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 12,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
  },
  optionAvatarWrap: {
    position: "relative",
  },
  workingDot: {
    position: "absolute",
    right: -1,
    bottom: -1,
    width: 9,
    height: 9,
    borderRadius: 4.5,
    borderWidth: 1.5,
  },
  optionInfo: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  optionNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  optionName: {
    flexShrink: 1,
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.body,
    fontWeight: "500",
  },
  optionSub: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 16,
  },
  roleBadge: {
    borderRadius: clubMobileRadius.chip,
    borderCurve: "continuous",
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  roleBadgeText: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.micro,
    lineHeight: 14,
    fontWeight: "500",
  },
  inviteTag: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.label,
    fontWeight: "600",
  },
});
