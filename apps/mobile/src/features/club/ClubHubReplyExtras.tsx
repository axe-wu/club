import {
  clubPullRequestStatus,
  selectClubHubReplyExtras,
  type ClubDeliverableStatusTone,
} from "@t3tools/client-runtime/club-deliverables";
import { clubHubReplyActivityLine } from "@t3tools/client-runtime/club-hub-attachments";
import { hubReplyRelayUrl, type HubMessage, type HubReplyExtras } from "@t3tools/contracts";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { formatBytes } from "../../lib/formatBytes";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { CopyTextButton } from "../threads/CopyTextButton";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { useClubMobilePalette } from "./clubTheme";
import { getActiveClubHubUrl } from "./clubHubEnvironment";

function openClubHubPullRequest(url: string) {
  void tryOpenExternalUrl(url, "pull-request");
}

/**
 * Agent 回复里带的 PR 卡片与计划模式方案：它们只在 Owner 本机线程里，
 * 由 Bridge 随回复结构化带到 Hub，群成员（含非 Owner）都能看到、点开。
 */
export function ClubHubReplyExtras(props: {
  readonly body: HubMessage["body"];
  readonly renderMarkdown: (text: string) => ReactNode;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const palette = useClubMobilePalette();
  const reply = selectClubHubReplyExtras(props.body);
  if (!reply) return null;
  const { extras, linked, hasActivity } = reply;
  const toneColor = (tone: ClubDeliverableStatusTone) =>
    tone === "ok"
      ? palette.statusDone
      : tone === "fail"
        ? palette.statusFailed
        : tone === "warn"
          ? palette.statusWaiting
          : palette.muted;
  return (
    <View testID="club-hub-reply-extras" style={styles.container}>
      {extras.files ? <ClubHubReplyFiles files={extras.files} /> : null}
      {linked.map((pr) => {
        const status = clubPullRequestStatus(pr, resolveMessage);
        return (
          <Pressable
            key={`${pr.host}:${pr.repository}:${pr.number}`}
            testID="club-hub-reply-pr"
            accessibilityRole="link"
            onPress={() => openClubHubPullRequest(pr.url)}
            style={({ pressed }) => [
              styles.card,
              { borderColor: palette.hair, backgroundColor: palette.surface },
              pressed && { opacity: 0.7 },
            ]}
          >
            <View style={styles.cardText}>
              <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                #{pr.number} {pr.snapshot?.title ?? pr.repository}
              </Text>
              <Text numberOfLines={1} style={[styles.sub, { color: palette.muted }]}>
                {pr.snapshot
                  ? `${pr.repository} · ${pr.snapshot.headBranch} → ${pr.snapshot.baseBranch}`
                  : pr.repository}
              </Text>
            </View>
            <Text style={[styles.status, { color: toneColor(status.tone) }]}>{status.text}</Text>
          </Pressable>
        );
      })}
      {extras.plan ? (
        <View
          style={[styles.plan, { borderColor: palette.hair, backgroundColor: palette.surface }]}
        >
          <View style={styles.planHeader}>
            <Text style={[styles.planTitle, { color: palette.ink }]} numberOfLines={2}>
              {proposedPlanTitle(extras.plan.markdown) ?? gt("Proposed plan")}
            </Text>
            <CopyTextButton
              accessibilityLabel={gt("Copy plan")}
              text={`${extras.plan.markdown.trimEnd()}\n`}
            />
          </View>
          {props.renderMarkdown(stripDisplayedPlanMarkdown(extras.plan.markdown))}
        </View>
      ) : null}
      {hasActivity ? <ClubHubReplyActivity extras={extras} /> : null}
    </View>
  );
}

/** 回复里的产出文件：点开时才经 Hub 中继去 Owner 电脑取，过期后只剩文件名。 */
function ClubHubReplyFiles(props: { readonly files: NonNullable<HubReplyExtras["files"]> }) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const [openedAt] = useState(() => Date.now());
  const hubUrl = getActiveClubHubUrl();
  return (
    <>
      {props.files.map((file) => {
        const url = hubReplyRelayUrl(hubUrl, file, openedAt);
        return (
          <Pressable
            key={file.assetPath}
            testID="club-hub-reply-file"
            accessibilityRole="link"
            disabled={!url}
            onPress={() => {
              if (url) void tryOpenExternalUrl(url, "file-preview");
            }}
            style={({ pressed }) => [
              styles.card,
              { borderColor: palette.hair, backgroundColor: palette.surface },
              !url && { opacity: 0.6 },
              pressed && { opacity: 0.7 },
            ]}
          >
            <View style={styles.cardText}>
              <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                {file.name}
              </Text>
              {!url || file.sizeBytes !== undefined ? (
                <Text numberOfLines={1} style={[styles.sub, { color: palette.muted }]}>
                  {url && file.sizeBytes !== undefined
                    ? formatBytes(file.sizeBytes)
                    : gt("Expired")}
                </Text>
              ) : null}
            </View>
          </Pressable>
        );
      })}
    </>
  );
}

/** 本轮工作一行摘要；有任务清单或引用来源时可展开。只有计数与步骤文字，不含命令与改动内容。 */
function ClubHubReplyActivity(props: { readonly extras: HubReplyExtras }) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const palette = useClubMobilePalette();
  const [open, setOpen] = useState(false);
  const { progress, sources } = props.extras;
  const line = clubHubReplyActivityLine(props.extras, resolveMessage);
  const expandable = Boolean(progress || sources);
  return (
    <View testID="club-hub-reply-activity">
      <Pressable
        disabled={!expandable}
        accessibilityRole="button"
        accessibilityState={expandable ? { expanded: open } : undefined}
        onPress={() => setOpen((value) => !value)}
        hitSlop={6}
      >
        <Text numberOfLines={1} style={[styles.sub, { color: palette.muted }]}>
          {expandable ? (open ? "▾ " : "▸ ") : ""}
          {line}
        </Text>
      </Pressable>
      {open ? (
        <View style={[styles.activityBody, { borderColor: palette.hair }]}>
          {progress?.steps.map((step) => (
            <Text
              key={step.text}
              style={[
                styles.sub,
                { color: step.status === "completed" ? palette.ink : palette.muted },
              ]}
            >
              {step.status === "completed" ? "✓ " : step.status === "running" ? "◐ " : "○ "}
              {step.text}
            </Text>
          ))}
          {sources ? (
            <>
              <Text style={[styles.sub, { color: palette.ink, fontWeight: "600" }]}>
                {gt("Sources")}
              </Text>
              {sources.map((source) => (
                <Pressable
                  key={source.url}
                  accessibilityRole="link"
                  onPress={() => void tryOpenExternalUrl(source.url, "markdown-link")}
                >
                  <Text numberOfLines={1} style={[styles.sub, { color: palette.taskBadgeInk }]}>
                    {source.title ?? source.url}
                  </Text>
                </Pressable>
              ))}
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 8, marginTop: 8 },
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  cardText: { flex: 1, minWidth: 0, gap: 2 },
  title: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "600" },
  sub: { fontSize: CLUB_FONT_SIZE.micro },
  status: { fontSize: CLUB_FONT_SIZE.micro },
  plan: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    padding: 12,
    gap: 8,
  },
  planHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  planTitle: { flex: 1, fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  activityBody: {
    gap: 4,
    marginTop: 6,
    paddingLeft: 10,
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
});
