import type { HubRoomAttachment } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";
import { FileSurfaceFailure, FileSurfaceLoading } from "../components/files/fileSurfaceChrome";
import { readClubHubAttachment } from "./clubHubStore";

export function ClubRoomAttachmentPreview({
  roomId,
  attachment,
  onBack,
  backLabel,
  onOpenInDialog,
  onOpenInRightPanel,
  onClose,
}: {
  readonly roomId: string;
  readonly attachment: HubRoomAttachment;
  readonly onBack?: (() => void) | undefined;
  readonly backLabel?: string | undefined;
  readonly onOpenInDialog?: (() => void) | undefined;
  readonly onOpenInRightPanel?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<
    | { readonly attempt: number; readonly file: Blob }
    | { readonly attempt: number; readonly error: true }
    | null
  >(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 读取 Hub 群聊附件字节用于预览，失败重试时重新拉取。
  useEffect(() => {
    let cancelled = false;
    void readClubHubAttachment({ roomId, attachmentId: attachment.id }).then(
      (bytes) => {
        if (cancelled) return;
        const file = new Blob([new Uint8Array(bytes)], { type: attachment.mimeType });
        setResult({ attempt, file });
      },
      () => {
        if (!cancelled) setResult({ attempt, error: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attachment, attempt, roomId]);

  const current = result?.attempt === attempt ? result : null;
  if (!current) return <FileSurfaceLoading />;
  if ("error" in current) {
    return (
      <FileSurfaceFailure
        message={gt("Couldn't load the attachment")}
        onRetry={() => setAttempt((value) => value + 1)}
      />
    );
  }
  return (
    <AttachmentFilePreview
      name={attachment.name}
      mimeType={attachment.mimeType}
      sizeBytes={attachment.sizeBytes}
      file={current.file}
      origin={gt("Group chat attachment")}
      {...(onBack ? { onBack } : {})}
      {...(backLabel ? { backLabel } : {})}
      {...(onOpenInDialog ? { onOpenInDialog } : {})}
      {...(onOpenInRightPanel ? { onOpenInRightPanel } : {})}
      {...(onClose ? { onClose } : {})}
    />
  );
}
