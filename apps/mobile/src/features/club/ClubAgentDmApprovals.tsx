import {
  canTerminateClubOutreach,
  clubOutreachStateLabel,
  isClubOutreachEnded,
} from "@t3tools/client-runtime/club-hub-outreach";
import {
  describeClubHubApproval,
  selectClubAgentDmApprovals,
} from "@t3tools/client-runtime/club-request-cards";
import type { HubAgentApproval, HubAgentApprovalScope } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  clubHubOutreaches,
  decideClubHubApproval,
  getClubHubApprovalContext,
  useClubHubAllApprovals,
  useClubHubOutreach,
  useClubHubState,
} from "./clubHubClient";
import { useClubMobilePalette } from "./clubTheme";

function MobileHubApprovalItem({
  approval,
  onOpenRoom,
}: {
  readonly approval: HubAgentApproval;
  readonly onOpenRoom?: ((roomId: string, focusSeq?: number) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const palette = useClubMobilePalette();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const presentation = describeClubHubApproval(approval, m, getClubHubApprovalContext(approval));

  const decide = (decision: "approved" | "rejected", scope?: HubAgentApprovalScope) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void decideClubHubApproval({
      roomId: approval.roomId,
      approvalId: approval.id,
      decision,
      ...(scope ? { scope } : {}),
    }).then(
      () => {
        setBusy(false);
      },
      (reason: unknown) => {
        setError(reason instanceof Error ? reason.message : gt("Failed to process approval"));
        setBusy(false);
      },
    );
  };

  const showJumpLink = presentation.canJumpToOriginal && onOpenRoom !== undefined;

  return (
    <View className="gap-2 rounded-2xl border border-border bg-card-alt px-3.5 py-3">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="flex-1 font-t3-bold text-xs text-foreground" numberOfLines={1}>
          {presentation.requesterLabel} · {presentation.sourceLabel}
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          {presentation.pendingStatusLabel}
        </Text>
      </View>
      <Text className="font-sans text-sm leading-5 text-foreground">{presentation.bodyText}</Text>
      {error ? <Text className="font-sans text-xs text-danger-foreground">{error}</Text> : null}
      <View className="flex-row flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
        {showJumpLink ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenRoom(approval.roomId, approval.requestSeq)}
            className="flex-row items-center gap-0.5 py-1"
          >
            <Text className="font-sans text-xs font-medium text-foreground-muted">
              {presentation.jumpToOriginalLabel}
            </Text>
            <SymbolView
              name="chevron.right"
              size={12}
              tintColor={palette.muted}
              type="monochrome"
            />
          </Pressable>
        ) : (
          <View />
        )}
        <View className="flex-row flex-wrap items-center justify-end gap-2">
          {presentation.actions.map((action) => (
            <Button
              key={action.id}
              label={action.label}
              tone={action.primary ? "primary" : "text"}
              size="compact"
              disabled={busy}
              onPress={() => void decide(action.decision, action.scope)}
            />
          ))}
        </View>
      </View>
    </View>
  );
}

function MobileActiveOutreachItem({
  approval,
  onOpenOutreach,
}: {
  readonly approval: HubAgentApproval;
  readonly onOpenOutreach?: ((outreachId: string) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const outreachMeta = approval.outreach;
  const outreach = useClubHubOutreach(outreachMeta?.id ?? null);
  const [ending, setEnding] = useState(false);

  if (!outreachMeta || !outreach || isClubOutreachEnded(outreach.state)) return null;
  const requester = outreachMeta.requesterName ?? approval.requesterUserId;
  const header = gt("{requester}'s {agent}", {
    requester,
    agent: outreachMeta.sourceAgentName,
  });

  const endNow = () => {
    if (ending) return;
    setEnding(true);
    void clubHubOutreaches.terminate(outreach.id).then(
      () => {
        setEnding(false);
      },
      () => {
        setEnding(false);
      },
    );
  };

  return (
    <View className="gap-2 rounded-2xl border border-border bg-card-alt px-3.5 py-2.5">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="flex-1 font-t3-bold text-xs text-foreground" numberOfLines={1}>
          {header} · {outreach.usedTurns}/{outreach.maxTurns}
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          {clubOutreachStateLabel(outreach, m)}
        </Text>
      </View>
      <View className="flex-row items-center justify-end gap-2">
        {onOpenOutreach ? (
          <Button
            label={gt("View conversation")}
            tone="text"
            size="compact"
            onPress={() => onOpenOutreach(outreach.id)}
          />
        ) : null}
        {canTerminateClubOutreach(outreach) ? (
          <Button
            label={ending ? gt("Ending…") : gt("End chat")}
            tone="danger"
            size="compact"
            disabled={ending}
            onPress={() => void endNow()}
          />
        ) : null}
      </View>
    </View>
  );
}

/** Mobile Agent DM 内的 Hub 审批卡（群 @ 协作、入群邀请、直连私聊、跨 Owner 外派）与进行中围观/中止入口。 */
export function ClubAgentDmApprovals(props: {
  readonly agentId: string;
  readonly onOpenOutreach?: ((outreachId: string) => void) | undefined;
  readonly onOpenRoom?: ((roomId: string, focusSeq?: number) => void) | undefined;
}) {
  const allApprovals = useClubHubAllApprovals();
  const currentUserId = useClubHubState().userId;
  const { pending, activeOutreach: active } = selectClubAgentDmApprovals(allApprovals, {
    agentId: props.agentId,
    currentUserId,
  });
  if (pending.length === 0 && active.length === 0) return null;
  return (
    <View className="gap-2 px-3 pb-2">
      {pending.map((approval) => (
        <MobileHubApprovalItem
          key={approval.id}
          approval={approval}
          onOpenRoom={props.onOpenRoom}
        />
      ))}
      {active.map((approval) => (
        <MobileActiveOutreachItem
          key={approval.id}
          approval={approval}
          onOpenOutreach={props.onOpenOutreach}
        />
      ))}
    </View>
  );
}
