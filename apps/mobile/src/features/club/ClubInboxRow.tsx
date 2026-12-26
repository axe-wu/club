import { CLUB_UNREAD_MENTION_LABEL } from "@t3tools/client-runtime/club-hub-mentions";
import { CLUB_INBOX_NEEDS_REPLY_LABEL } from "@t3tools/client-runtime/club-task-labels";
import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import type { EnvironmentId } from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { SymbolView } from "expo-symbols";
import { useGT, useMessages } from "gt-react-native";
import { memo } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { ClubText as AppText } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { Menu } from "../../components/ui/Menu";
import { ClubAgentBadge } from "./ClubAgentBadge";
import { ClubAvatar } from "./ClubAvatarView";
import { ClubGroupAvatar, type ClubGroupAvatarMember } from "./ClubGroupAvatar";
import { useClubMobilePalette } from "./clubTheme";

export interface ClubInboxRowProps {
  readonly title: string;
  /** 名字后的弱化说明，如外派私聊里的「某某的代理」。 */
  readonly subtitle?: string | undefined;
  readonly preview: string;
  readonly time: string;
  readonly unreadCount: number;
  readonly pinned: boolean;
  readonly isWorking: boolean;
  readonly onPress: () => void;
  readonly avatarUrl?: string | null;
  readonly avatarEnvironmentId?: EnvironmentId;
  readonly avatarId?: string;
  readonly isGroup?: boolean;
  /** 群聊成员，按桌面端规则拼成群头像。 */
  readonly groupMembers?: ReadonlyArray<ClubGroupAvatarMember>;
  readonly runtime?: string | null;
  readonly isAgent?: boolean;
  readonly isOnline?: boolean;
  readonly mentioned?: boolean;
  readonly pendingApproval?: boolean;
  readonly pendingReply?: boolean;
  readonly onApprovalPress?: () => void;
  readonly onReplyPress?: () => void;
  readonly onTogglePinned?: () => void;
  readonly onMarkRead?: () => void;
  /** 当前用户对该会话开了免打扰：未读只显示灰点，@ 本人和待审批仍醒目。 */
  readonly muted?: boolean;
  readonly onToggleMuted?: () => void;
  readonly onRemove?: () => void;
}

export const ClubInboxRow = memo(function ClubInboxRow({
  title,
  subtitle,
  preview,
  time,
  unreadCount,
  pinned,
  isWorking,
  onPress,
  avatarUrl,
  avatarEnvironmentId,
  avatarId,
  isGroup = false,
  groupMembers,
  runtime,
  isAgent = true,
  isOnline = false,
  mentioned = false,
  pendingApproval = false,
  pendingReply = false,
  onApprovalPress,
  onReplyPress,
  onTogglePinned,
  onMarkRead,
  muted = false,
  onToggleMuted,
  onRemove,
}: ClubInboxRowProps) {
  const gt = useGT();
  const messages = useMessages();
  const needsReplyLabel = messages(CLUB_INBOX_NEEDS_REPLY_LABEL);
  const mentionLabel = messages(CLUB_UNREAD_MENTION_LABEL);
  const palette = useClubMobilePalette();
  const { fontScale } = useWindowDimensions();
  const previewLines = fontScale >= 1.35 ? 2 : 1;
  const lineGap = Math.max(4, 46 - 42 * fontScale);
  const minHeight = Math.max(
    78,
    Math.ceil(22 * fontScale + lineGap + 20 * fontScale * previewLines + 30),
  );
  const hasUnread = unreadCount > 0 || mentioned;
  const quietUnread = unreadCount > 0 && muted && !mentioned && !pendingApproval;
  const previewUnread = unreadCount > 0 || pendingApproval || mentioned;
  const hasProviderIcon =
    runtime === "antigravity" ||
    runtime === "claudeAgent" ||
    getProviderClient(runtime)?.icon != null;
  const menuActions: (MenuAction & { readonly id: string })[] = [];
  const callbacks: Record<string, (() => void) | undefined> = {
    pin: onTogglePinned,
    read: onMarkRead,
    approval: onApprovalPress,
    reply: onReplyPress,
    mute: onToggleMuted,
    remove: onRemove,
  };
  if (onTogglePinned) {
    menuActions.push({
      id: "pin",
      title: pinned ? gt("Unpin") : gt("Pin"),
      image: pinned ? "pin.slash" : "pin",
    });
  }
  if (hasUnread && onMarkRead) {
    menuActions.push({ id: "read", title: gt("Mark as read"), image: "checkmark.message" });
  }
  if (onToggleMuted) {
    menuActions.push({
      id: "mute",
      title: muted ? gt("Unmute") : gt("Mute notifications"),
      image: muted ? "bell" : "bell.slash",
    });
  }
  if (onRemove) {
    menuActions.push({
      id: "remove",
      title: gt("Remove from list"),
      image: "minus.circle",
      attributes: { destructive: true },
    });
  }
  const accessibilityActions = menuActions.map((action) => ({
    name: action.id,
    label: action.title,
  }));
  if (pendingApproval && onApprovalPress) {
    accessibilityActions.push({ name: "approval", label: gt("Handle pending approval") });
  }
  if (pendingReply && onReplyPress) {
    accessibilityActions.push({
      name: "reply",
      label: gt("Handle {label}", { label: needsReplyLabel }),
    });
  }
  const label = [
    title,
    subtitle,
    isAgent ? runtime || "Agent" : undefined,
    isWorking
      ? gt("Working", { $context: "agent presence in the inbox" })
      : isOnline
        ? gt("Online")
        : undefined,
    pinned ? gt("Pinned") : undefined,
    muted ? gt("Muted") : undefined,
    pendingApproval ? gt("Pending approval") : undefined,
    pendingReply ? needsReplyLabel : undefined,
    mentioned ? mentionLabel : undefined,
    unreadCount > 0
      ? gt("{count, plural, one {{count} unread} other {{count} unread}}", { count: unreadCount })
      : undefined,
    preview,
    time,
  ]
    .filter(Boolean)
    .join(gt(", ", { $context: "separator between accessibility label parts" }));

  const row = (
    <Pressable
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={({ nativeEvent }) => callbacks[nativeEvent.actionName]?.()}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          minHeight,
          backgroundColor: pressed
            ? palette.surfaceOverlay
            : pinned
              ? palette.pinnedRow
              : palette.canvas,
        },
      ]}
    >
      <View style={styles.avatarSlot} pointerEvents="none" accessibilityElementsHidden>
        {isGroup ? (
          <ClubGroupAvatar
            members={groupMembers ?? []}
            size={46}
            environmentId={avatarEnvironmentId ?? null}
          />
        ) : (
          <ClubAvatar
            environmentId={avatarEnvironmentId ?? null}
            avatarUrl={avatarUrl}
            avatarId={avatarId ?? title}
            name={title}
            size={46}
            fontSize={18}
          />
        )}
        {isWorking || isOnline ? (
          <View
            style={[
              styles.presence,
              {
                backgroundColor: isWorking ? palette.statusRunning : palette.statusDone,
                borderColor: pinned ? palette.pinnedRow : palette.canvas,
              },
            ]}
          />
        ) : null}
      </View>
      <View style={[styles.content, { gap: lineGap }]}>
        <View style={[styles.firstLine, { minHeight: 22 * fontScale }]}>
          <View style={styles.nameGroup}>
            <AppText numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
              {title}
            </AppText>
            {isAgent ? <ClubAgentBadge /> : null}
            {subtitle ? (
              <AppText numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {subtitle}
              </AppText>
            ) : null}
            {muted ? (
              <SymbolView
                name="bell.slash"
                size={12 * fontScale}
                tintColor={palette.muted}
                accessibilityLabel={gt("Muted")}
              />
            ) : null}
            {isAgent && hasProviderIcon ? (
              <View style={styles.runtime} pointerEvents="none">
                <ProviderIcon provider={runtime} size={13 * fontScale} />
              </View>
            ) : null}
          </View>
          <AppText numberOfLines={1} style={[styles.time, { color: palette.muted }]}>
            {time}
          </AppText>
        </View>
        <View
          style={[
            styles.secondLine,
            previewLines > 1 ? styles.secondLineMulti : styles.secondLineSingle,
          ]}
        >
          <AppText
            numberOfLines={previewLines}
            style={[styles.preview, { color: previewUnread ? palette.ink : palette.muted }]}
          >
            {pendingApproval ? (
              <AppText
                style={[styles.mark, { color: palette.statusFailed }]}
                onPress={
                  onApprovalPress
                    ? (event) => {
                        event.stopPropagation();
                        onApprovalPress();
                      }
                    : undefined
                }
              >
                {gt("[Pending approval] ")}
              </AppText>
            ) : null}
            {pendingReply ? (
              <AppText
                style={[styles.mark, { color: palette.statusFailed }]}
                onPress={
                  onReplyPress
                    ? (event) => {
                        event.stopPropagation();
                        onReplyPress();
                      }
                    : undefined
                }
              >
                {`[${needsReplyLabel}] `}
              </AppText>
            ) : null}
            {mentioned ? (
              <AppText style={[styles.mark, { color: palette.statusFailed }]}>
                {`[${mentionLabel}] `}
              </AppText>
            ) : null}
            {preview}
          </AppText>
          {unreadCount > 0 ? (
            quietUnread ? (
              <View
                accessibilityElementsHidden
                style={[
                  styles.mutedUnreadDot,
                  previewLines > 1 ? styles.badgeTopAligned : null,
                  { backgroundColor: palette.muted },
                ]}
              />
            ) : (
              <View
                accessibilityElementsHidden
                style={[
                  styles.unreadBadge,
                  previewLines > 1 ? styles.badgeTopAligned : null,
                  { backgroundColor: palette.unread },
                ]}
              >
                <AppText
                  allowFontScaling={false}
                  numberOfLines={1}
                  style={[styles.unreadBadgeText, { color: palette.onStatus }]}
                >
                  {unreadCount > 99 ? "99+" : String(unreadCount)}
                </AppText>
              </View>
            )
          ) : null}
        </View>
      </View>
    </Pressable>
  );

  return menuActions.length > 0 ? (
    <Menu
      actions={menuActions}
      shouldOpenOnLongPress
      onPressAction={({ nativeEvent }) => callbacks[nativeEvent.event]?.()}
    >
      {row}
    </Menu>
  ) : (
    row
  );
});

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 15,
    gap: 13,
  },
  avatarSlot: { width: 46, height: 46, flexShrink: 0 },
  presence: {
    position: "absolute",
    width: 11,
    height: 11,
    borderRadius: 5.5,
    borderWidth: 1.5,
    right: 1,
    bottom: 1,
  },
  content: { flex: 1, minWidth: 0 },
  firstLine: { flexDirection: "row", alignItems: "baseline", gap: 8 },
  nameGroup: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: 5 },
  title: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.body,
    lineHeight: 22,
    fontWeight: "600",
    flexShrink: 1,
  },
  subtitle: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16, flexShrink: 2 },
  runtime: { alignSelf: "center", flexShrink: 0 },
  time: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.label,
    lineHeight: 18,
    flexShrink: 0,
    fontVariant: ["tabular-nums"],
    textAlign: "right",
  },
  secondLine: { flexDirection: "row", gap: 8 },
  secondLineSingle: { alignItems: "center" },
  secondLineMulti: { alignItems: "flex-start" },
  badgeTopAligned: { marginTop: 2 },
  mutedUnreadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    opacity: 0.45,
    flexShrink: 0,
  },
  unreadBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 5,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  unreadBadgeText: {
    fontFamily: "System",
    fontSize: 11,
    lineHeight: 13,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  preview: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 20,
    flex: 1,
    minWidth: 0,
  },
  mark: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 20,
    fontWeight: "600",
  },
});
