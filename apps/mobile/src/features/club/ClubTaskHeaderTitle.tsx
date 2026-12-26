import { formatClubTaskCode } from "@t3tools/client-runtime/club-task-code";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";

import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import * as Dialog from "../../components/ui/Dialog";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { ClubDetailHeaderTitleContainer } from "./clubHeader";
import type { ClubTaskDisplayStatus, ClubTaskStatusTone } from "./clubTaskPresentation";
import { ClubTaskStatusIcon } from "./ClubTaskStatusIcon";
import { useClubMobilePalette } from "./clubTheme";

export function ClubTaskHeaderTitle(props: {
  readonly title: string;
  readonly taskNumber?: number | null;
  /** 已格式化的权威编号（如 `CLUB-16`），优先于 taskNumber 展示。 */
  readonly taskCode?: string | null;
  /** 本地任务显示「任务 #N」，群任务缺失短码时回退「群任务 #N」。 */
  readonly taskCodeKind?: "local" | "group";
  readonly machineLabel?: string | null;
  /** 群任务的来源群，如「来自 club 开发群」。 */
  readonly originLabel?: string | null;
  readonly statusKey?: ClubTaskDisplayStatus["key"] | null;
  readonly statusLabel?: string | null;
  readonly statusTone?: ClubTaskStatusTone | null;
  /** 连接异常时在第二行替代次要信息（来源群/常规状态），保留任务编号。 */
  readonly connectionLabel?: string | null;
}) {
  const gt = useGT();
  const resolveText = useMessages();
  const palette = useClubMobilePalette();
  const taskCode =
    props.taskCode?.trim() ||
    formatClubTaskCode(props.taskCodeKind ?? "local", props.taskNumber, resolveText);
  const hasStatus = Boolean(props.statusLabel && props.statusTone);
  const connectionLabel = props.connectionLabel?.trim() || null;
  const machineLabel = props.machineLabel?.trim() || null;
  const originLabel = props.originLabel?.trim() || null;
  const showFullTitle = () => {
    const heading = taskCode ?? gt("Task title");
    const metaLines = [
      originLabel,
      machineLabel ? gt("Machine: {machine}", { machine: machineLabel }) : null,
      props.statusLabel ? gt("Status: {status}", { status: props.statusLabel }) : null,
    ].filter(Boolean);
    const detail = metaLines.length > 0 ? `${props.title}\n\n${metaLines.join("\n")}` : props.title;
    Dialog.alert(heading, detail, [
      { text: gt("Copy title"), onPress: () => copyTextWithHaptic(props.title) },
      { text: gt("Close"), style: "cancel" },
    ]);
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={gt("Tap to see the full title")}
      onPress={showFullTitle}
      style={({ pressed }) => (pressed ? styles.pressed : undefined)}
    >
      <ClubDetailHeaderTitleContainer
        accessibilityLabel={[
          props.title,
          taskCode,
          connectionLabel,
          originLabel,
          machineLabel,
          props.statusLabel,
        ]
          .filter(Boolean)
          .join(gt(", ", { $context: "separator between accessibility label parts" }))}
        testID="club-task-header"
        fallbackItemsWidth={168}
        maxWidth={230}
        minWidth={108}
      >
        <Text
          allowFontScaling={false}
          numberOfLines={1}
          testID="club-task-header-title"
          style={[styles.title, { color: palette.ink }]}
        >
          {props.title}
        </Text>
        {taskCode || connectionLabel || originLabel || hasStatus ? (
          <View style={styles.subtitleRow}>
            {taskCode ? (
              <Text allowFontScaling={false} style={[styles.meta, { color: palette.muted }]}>
                {connectionLabel || originLabel || hasStatus ? `${taskCode} · ` : taskCode}
              </Text>
            ) : null}
            {connectionLabel ? (
              <Text
                allowFontScaling={false}
                numberOfLines={1}
                style={[styles.meta, styles.shrink, { color: palette.muted }]}
              >
                {connectionLabel}
              </Text>
            ) : (
              <>
                {originLabel ? (
                  <Text
                    allowFontScaling={false}
                    numberOfLines={1}
                    style={[styles.meta, styles.shrink, { color: palette.muted }]}
                  >
                    {hasStatus ? `${originLabel} · ` : originLabel}
                  </Text>
                ) : null}
                {hasStatus && props.statusTone ? (
                  <>
                    {props.statusKey ? (
                      <View style={styles.icon}>
                        <ClubTaskStatusIcon
                          statusKey={props.statusKey}
                          color={palette[props.statusTone]}
                          size={11}
                        />
                      </View>
                    ) : (
                      <View style={[styles.dot, { backgroundColor: palette[props.statusTone] }]} />
                    )}
                    <Text
                      allowFontScaling={false}
                      numberOfLines={1}
                      style={[styles.status, { color: palette[props.statusTone] }]}
                    >
                      {props.statusLabel}
                    </Text>
                  </>
                ) : null}
              </>
            )}
          </View>
        ) : null}
      </ClubDetailHeaderTitleContainer>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pressed: {
    opacity: 0.72,
  },
  title: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.body,
    fontWeight: "600",
    lineHeight: 20,
  },
  subtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 1,
  },
  meta: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 15,
    fontVariant: ["tabular-nums"],
  },
  shrink: {
    flexShrink: 1,
  },
  icon: {
    marginRight: 3,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginRight: 4,
  },
  status: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 15,
    fontWeight: "600",
    flexShrink: 0,
  },
});
