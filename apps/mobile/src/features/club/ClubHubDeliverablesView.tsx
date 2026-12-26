import {
  selectClubHubRoomDeliverables,
  type ClubHubDeliverableAttachmentItem,
} from "@t3tools/client-runtime/club-deliverables";
import type { HubReplyPullRequest, HubRoomAttachment, HubRoomSnapshot } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { PullRequestDiffStats } from "../pull-requests/PullRequestPresentation";
import { pullRequestChecksStatus, pullRequestStatus } from "../pull-requests/pullRequestStatus";
import { HtmlRenderWebView } from "../threads/HtmlRenderWebView";
import { useClubHubState } from "./clubHubClient";
import { ClubDeliverablesOverview, ClubPlanPreviewModal } from "./ClubDeliverablesView";
import { useOpenClubHubAttachment } from "./ClubHubRoomAttachments";
import { ClubText as Text } from "./ClubText";
import { useClubMobilePalette } from "./clubTheme";
import { CLUB_FONT_SIZE } from "./clubType";

function HubPullRequestRow(props: {
  readonly pr: HubReplyPullRequest;
  readonly separator: boolean;
  readonly onPress: () => void;
}) {
  const palette = useClubMobilePalette();
  const messages = useMessages();
  const { pr } = props;
  const snap = pr.snapshot;
  const status = snap ? pullRequestStatus(snap, messages) : null;
  const open = snap === null || snap.state === "open";
  const checks = open && snap?.checksState ? pullRequestChecksStatus(snap.checksState) : null;
  const additions = snap?.additions ?? 0;
  const deletions = snap?.deletions ?? 0;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.prRow,
        props.separator && {
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: palette.hair,
        },
        pressed && { opacity: 0.7 },
      ]}
    >
      <View style={styles.prIconWrap}>
        <SymbolView
          name={status?.icon ?? PullRequestGlyph.pullRequest}
          size={18}
          tintColorClassName={status?.tint ?? "accent-icon-muted"}
        />
      </View>
      <View style={styles.prMain}>
        <View style={styles.prMetaRow}>
          <Text numberOfLines={1} style={[styles.prRepo, { color: palette.muted }]}>
            {pr.repository}
          </Text>
          <Text style={[styles.prNumber, { color: palette.muted }]}>#{pr.number}</Text>
          <View style={{ flex: 1 }} />
          {checks ? (
            <SymbolView name={checks.icon} size={13} tintColorClassName={checks.tint} />
          ) : null}
          {additions + deletions > 0 ? (
            <PullRequestDiffStats additions={additions} deletions={deletions} compact />
          ) : null}
        </View>
        <Text numberOfLines={2} style={[styles.prTitle, { color: palette.ink }]}>
          {snap?.title ?? pr.repository}
        </Text>
        {snap ? (
          <Text numberOfLines={1} style={[styles.prBranch, { color: palette.muted }]}>
            {snap.headBranch} → {snap.baseBranch}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

/**
 * Hub 群任务房的交付物页：与私聊任务同一套总览（统计 + 原生样式 PR 列表 + 附件列表 + 缺失项），
 * 非 Owner 也能看；点击 PR 优先尝试应用内原生打开，不可达时降级外链浏览器。
 */
export function ClubHubDeliverablesView(props: {
  readonly roomId: string;
  readonly snapshot: Pick<HubRoomSnapshot, "room" | "messages">;
  readonly topInset: number;
  readonly renderMarkdown: (text: string) => ReactNode;
}) {
  const palette = useClubMobilePalette();
  const resolveMessage = useMessages();
  const hubState = useClubHubState();
  const openPullRequest = useOpenPullRequest();
  const openAttachment = useOpenClubHubAttachment(props.roomId);
  const [openedAt] = useState(() => Date.now());
  const [plan, setPlan] = useState<{ title: string; markdown: string } | null>(null);
  const [htmlPreview, setHtmlPreview] = useState<{
    readonly title: string;
    readonly url: string;
    readonly screenshot: HubRoomAttachment | null;
  } | null>(null);
  const messages = props.snapshot.messages;
  const taskStatus = props.snapshot.room.taskStatus;
  const view = useMemo(
    () =>
      selectClubHubRoomDeliverables(
        { messages, taskStatus, hubUrl: hubState.url, now: openedAt },
        resolveMessage,
      ),
    [messages, taskStatus, hubState.url, openedAt, resolveMessage],
  );
  const openAttachmentItem = (item: ClubHubDeliverableAttachmentItem) => {
    switch (item.kind) {
      case "plan":
        setPlan({ title: item.title, markdown: item.markdown });
        return;
      case "html":
        if (item.url) {
          setHtmlPreview({ title: item.title, url: item.url, screenshot: item.screenshot });
        } else if (item.screenshot) {
          void openAttachment(item.screenshot);
        }
        return;
      case "attachment":
        void openAttachment(item.attachment);
        return;
    }
  };
  return (
    <View
      testID="club-hub-deliverables"
      style={[styles.container, { backgroundColor: palette.canvas }]}
    >
      <ClubDeliverablesOverview
        prStats={view.prStats}
        tokenStats={null}
        pullRequestCount={view.pullRequests.length}
        pullRequestsSection={
          view.pullRequests.length > 0 ? (
            <View
              style={[
                styles.cardBox,
                { borderColor: palette.hair, backgroundColor: palette.surface },
              ]}
            >
              {view.pullRequests.map((pr, index) => (
                <HubPullRequestRow
                  key={`${pr.host}:${pr.repository}:${pr.number}`}
                  pr={pr}
                  separator={index < view.pullRequests.length - 1}
                  onPress={() => void openPullRequest(pr.url)}
                />
              ))}
            </View>
          ) : null
        }
        attachments={view.attachments}
        remainingIssues={view.remainingIssues}
        empty={view.empty}
        emptyMessage={view.emptyMessage}
        topInset={props.topInset}
        onAction={(_id, action) => void openPullRequest(action.url)}
        onOpenAttachment={openAttachmentItem}
      />
      <ClubPlanPreviewModal title={plan?.title ?? null} onClose={() => setPlan(null)}>
        {plan ? (
          <ScrollView contentContainerStyle={styles.planBody}>
            {props.renderMarkdown(plan.markdown)}
          </ScrollView>
        ) : null}
      </ClubPlanPreviewModal>
      <ClubPlanPreviewModal title={htmlPreview?.title ?? null} onClose={() => setHtmlPreview(null)}>
        {htmlPreview ? (
          <View testID="club-hub-deliverable-html-webview" style={styles.htmlBody}>
            <HtmlRenderWebView
              uri={htmlPreview.url}
              title={htmlPreview.title}
              nested={false}
              onLoadError={() => {
                const shot = htmlPreview.screenshot;
                setHtmlPreview(null);
                if (shot) void openAttachment(shot);
              }}
            />
          </View>
        ) : null}
      </ClubPlanPreviewModal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  htmlBody: { flex: 1 },
  cardBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    overflow: "hidden",
  },
  prRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  prIconWrap: { paddingTop: 2 },
  prMain: { flex: 1, minWidth: 0, gap: 3 },
  prMetaRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  prRepo: { fontSize: CLUB_FONT_SIZE.micro, flexShrink: 1 },
  prNumber: { fontSize: CLUB_FONT_SIZE.micro },
  prTitle: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "500", lineHeight: 19 },
  prBranch: { fontSize: CLUB_FONT_SIZE.micro },
  planBody: { padding: 16, paddingBottom: 40 },
});
