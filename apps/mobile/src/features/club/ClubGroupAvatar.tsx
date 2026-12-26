import { clubGroupAvatarLayout } from "@t3tools/client-runtime/club-group-avatar";
import type { EnvironmentId } from "@t3tools/contracts";
import { memo } from "react";
import { StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubAvatar } from "./ClubAvatarView";
import { useClubMobilePalette } from "./clubTheme";

export interface ClubGroupAvatarMember {
  readonly actorKind: string;
  readonly actorId: string;
  readonly name?: string | null;
  readonly avatarUrl?: string | null;
}

/** 群头像拼图，与桌面端 `.club-group-mosaic` 共用 `clubGroupAvatarLayout` 的默认间距、圆角与分行规则。 */
export const ClubGroupAvatar = memo(function ClubGroupAvatar({
  members,
  size,
  environmentId = null,
}: {
  readonly members: ReadonlyArray<ClubGroupAvatarMember>;
  readonly size: number;
  readonly environmentId?: EnvironmentId | null;
}) {
  const palette = useClubMobilePalette();
  const mosaic = clubGroupAvatarLayout(members, size);
  return (
    <View
      style={[
        styles.container,
        {
          width: size,
          height: size,
          borderRadius: mosaic.borderRadius,
          gap: mosaic.gap,
          backgroundColor: palette.surfaceRaised,
        },
      ]}
    >
      {mosaic.rows.length === 0 ? (
        <SymbolView name="person.2" size={20} tintColor={palette.ink} />
      ) : (
        mosaic.rows.map((row) => (
          <View
            key={`${row[0]?.actorKind}:${row[0]?.actorId}`}
            style={[styles.row, { gap: mosaic.gap }]}
          >
            {row.map((member) => (
              <ClubAvatar
                key={`${member.actorKind}:${member.actorId}`}
                environmentId={environmentId}
                avatarUrl={member.avatarUrl}
                avatarId={member.actorId}
                name={member.name ?? member.actorId}
                size={mosaic.cell}
                fontSize={Math.max(6, Math.round(mosaic.cell * 0.5))}
                borderRadius={0}
              />
            ))}
          </View>
        ))
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    justifyContent: "center",
  },
});
