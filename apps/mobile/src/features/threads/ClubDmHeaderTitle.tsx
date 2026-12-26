import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import { useGT } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import { Pressable, StyleSheet, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ClubAgentBadge } from "../club/ClubAgentBadge";
import { ClubAvatar } from "../club/ClubAvatarView";
import { ClubDetailHeaderTitleContainer } from "../club/clubHeader";
import { useClubMobilePalette } from "../club/clubTheme";

export function ClubDmHeaderTitle(props: {
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly name: string;
  readonly status: string;
  readonly presence: "online" | "running" | "waiting" | "failed" | null;
  readonly provider: string | null;
  readonly avatarUrl?: string;
  readonly onPress?: () => void;
}) {
  const palette = useClubMobilePalette();
  const gt = useGT();
  const hasProviderIcon =
    props.provider === "antigravity" ||
    props.provider === "claudeAgent" ||
    getProviderClient(props.provider)?.icon != null;
  const visibleStatus = props.presence === "online" ? "" : props.status;

  const content = (
    <ClubDetailHeaderTitleContainer
      accessibilityLabel={[props.name, visibleStatus].filter(Boolean).join("，")}
      testID="club-dm-header"
      fallbackItemsWidth={132}
      maxWidth={240}
      minWidth={112}
      leading={
        <View style={styles.avatarSlot} pointerEvents="none">
          <ClubAvatar
            testID="club-dm-header-avatar"
            environmentId={props.environmentId}
            avatarId={props.agentId}
            avatarUrl={props.avatarUrl}
            name={props.name}
            size={28}
            fontSize={11}
          />
          {props.presence !== null ? (
            <View
              testID="club-dm-header-presence"
              style={[
                styles.presence,
                {
                  borderColor: palette.canvas,
                  backgroundColor: {
                    running: palette.statusRunning,
                    online: palette.statusDone,
                    waiting: palette.statusWaiting,
                    failed: palette.statusFailed,
                  }[props.presence],
                },
              ]}
            />
          ) : null}
        </View>
      }
    >
      <View style={styles.nameRow}>
        <Text
          allowFontScaling={false}
          numberOfLines={1}
          testID="club-dm-header-name"
          style={[styles.name, { color: palette.ink }]}
        >
          {props.name}
        </Text>
        {hasProviderIcon ? (
          <ProviderIcon provider={props.provider} size={13} />
        ) : (
          <ClubAgentBadge />
        )}
      </View>
      {visibleStatus ? (
        <Text
          allowFontScaling={false}
          numberOfLines={1}
          testID="club-dm-header-status"
          style={[styles.status, { color: palette.muted }]}
        >
          {visibleStatus}
        </Text>
      ) : null}
    </ClubDetailHeaderTitleContainer>
  );

  if (!props.onPress) return content;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("View {name}’s profile", { name: props.name })}
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  avatarSlot: { width: 28, height: 28, flexShrink: 0 },
  presence: {
    position: "absolute",
    left: 28 * (0.5 + Math.SQRT1_2 / 2) - 4.5,
    top: 28 * (0.5 + Math.SQRT1_2 / 2) - 4.5,
    width: 9,
    height: 9,
    borderRadius: 4.5,
    borderWidth: 1.5,
  },
  nameRow: { flexDirection: "row", alignItems: "center", height: 21, gap: 6 },
  name: { fontFamily: "System", fontSize: 17, fontWeight: "600", lineHeight: 21, flexShrink: 1 },
  status: { fontFamily: "System", fontSize: 13, lineHeight: 16, marginTop: -1 },
});
