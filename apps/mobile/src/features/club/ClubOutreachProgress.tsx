import type {
  OrchestrationV2ClubCustodyForm,
  OrchestrationV2ClubOutreachForm,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import type { ColorValue } from "react-native";

import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { useNowMinuteMs } from "../../lib/clock";
import { ClubCustodyExecutedCard, ClubOutreachProgressCard } from "../threads/ClubOutreachCards";
import { ClubHubMessageAttachments } from "./ClubHubRoomAttachments";
import { useOutreachProfile } from "./useOutreachProfile";
import { clubHubOutreaches, useClubHubCustody, useClubHubOutreach } from "./clubHubClient";

/** Live progress of a sent-out agent; older Hubs without outreach reads keep the card's summary. */
export function ClubOutreachProgress(props: {
  readonly outreachId: string;
  readonly form: OrchestrationV2ClubOutreachForm;
  readonly fallbackSummary?: string | undefined;
  readonly iconColor: ColorValue;
  readonly onOpen?: (() => void) | undefined;
}) {
  const { form, outreachId } = props;
  const outreach = useClubHubOutreach(outreachId);
  const profile = useOutreachProfile(
    (form.targetKind ?? "person") === "person" && form.targetUserId === form.targetName
      ? form.targetUserId
      : undefined,
  );
  const nowMs = useNowMinuteMs();
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the outreach once; later changes arrive as outreach.updated frames
  useEffect(() => {
    void clubHubOutreaches.read(outreachId).catch(() => undefined);
  }, [outreachId]);
  return (
    <>
      <ClubOutreachProgressCard
        form={profile?.name ? { ...form, targetName: profile.name } : form}
        outreach={outreach}
        fallbackSummary={props.fallbackSummary}
        nowMs={nowMs}
        iconColor={props.iconColor}
        onOpen={props.onOpen}
        renderAttachments={(roomId, attachments) => (
          <ClubHubMessageAttachments
            roomId={roomId}
            attachments={attachments}
            hasText={false}
            onPressPreviewImage={setPreviewFile}
          />
        )}
      />
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </>
  );
}

/** Live custody card in the Owner-Agent DM; subscribes to custody.updated via clubHubClient. */
export function ClubCustodyExecuted(props: { readonly form: OrchestrationV2ClubCustodyForm }) {
  const custody = useClubHubCustody();
  const nowMs = useNowMinuteMs();
  return (
    <ClubCustodyExecutedCard
      form={props.form}
      custody={custody}
      nowMs={nowMs}
      onStop={() => clubHubOutreaches.custodyStop()}
    />
  );
}
