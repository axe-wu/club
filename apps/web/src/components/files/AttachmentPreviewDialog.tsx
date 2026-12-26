import type {
  AssetResource,
  EnvironmentId,
  HubRoomAttachment,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { create } from "zustand";

import {
  getClubFilePreviewController,
  isActiveElementInClubSidePanel,
  type ClubActiveFile,
} from "../../club/clubFilePreviewController";
import { ClubRoomAttachmentPreview } from "../../club/ClubRoomAttachmentPreview";
import {
  rightPanelHostRef,
  selectActiveRightPanel,
  useRightPanelStore,
} from "../../rightPanelStore";
import type { ChatFileAttachment } from "../../types";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { documentPreviewTarget, workspaceFileMediaResource } from "./documentPreviewTarget";
import { FileSurfaceFailure, FileSurfaceLoading } from "./fileSurfaceChrome";

type AttachmentPreviewAsset =
  | { environmentId: EnvironmentId; attachmentId: string }
  | {
      environmentId: EnvironmentId;
      resource: Extract<AssetResource, { _tag: "media-file" | "draft-workspace-file" }>;
    };

export interface AttachmentPreviewDialogFile {
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** Bytes already in hand, such as a group-room attachment. */
  readonly file?: Blob | undefined;
  readonly asset?: AttachmentPreviewAsset | undefined;
  readonly roomAttachment?:
    | { readonly roomId: string; readonly attachment: HubRoomAttachment }
    | undefined;
  readonly htmlRender?: boolean | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly origin?: string | undefined;
  readonly filePath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly revealLine?: number | null | undefined;
  readonly revealRequestId?: number | undefined;
  readonly onOpenInRightPanel?: (() => void) | undefined;
}

/** The file preview the right panel shows, in a dialog over the conversation. */
export function AttachmentPreviewDialog(
  props: AttachmentPreviewDialogFile & {
    /** Set while the bytes are still loading or failed to; the preview mounts once they arrive. */
    readonly status?:
      | { readonly loading: true }
      | { readonly error: string; readonly onRetry: () => void };
    readonly onClose: () => void;
  },
) {
  const {
    status,
    onClose,
    onOpenInRightPanel,
    file,
    asset,
    roomAttachment,
    htmlRender,
    threadRef,
    origin,
    filePath,
    cwd,
    revealLine,
    revealRequestId,
  } = props;
  const moveToRightPanel = onOpenInRightPanel
    ? () => {
        onClose();
        onOpenInRightPanel();
      }
    : undefined;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        className="h-[min(85vh,52rem)] max-w-4xl overflow-hidden"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">{props.name}</DialogTitle>
        {status && "loading" in status ? (
          <FileSurfaceLoading />
        ) : status ? (
          <FileSurfaceFailure message={status.error} onRetry={status.onRetry} />
        ) : roomAttachment ? (
          <ClubRoomAttachmentPreview
            roomId={roomAttachment.roomId}
            attachment={roomAttachment.attachment}
            {...(moveToRightPanel ? { onOpenInRightPanel: moveToRightPanel } : {})}
            onClose={onClose}
          />
        ) : (
          <AttachmentFilePreview
            name={props.name}
            mimeType={props.mimeType}
            sizeBytes={props.sizeBytes}
            {...(file ? { file } : {})}
            {...(asset ? { asset } : {})}
            {...(htmlRender ? { htmlRender } : {})}
            {...(threadRef ? { threadRef } : {})}
            {...(origin ? { origin } : {})}
            {...(filePath !== undefined ? { filePath } : {})}
            {...(cwd !== undefined ? { cwd } : {})}
            {...(revealLine !== undefined ? { revealLine } : {})}
            {...(revealRequestId !== undefined ? { revealRequestId } : {})}
            {...(moveToRightPanel ? { onOpenInRightPanel: moveToRightPanel } : {})}
            onClose={onClose}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

const useDocumentPreviewRequest = create<{ request: AttachmentPreviewDialogFile | null }>(() => ({
  request: null,
}));

let dialogRevealRequestCounter = 0;

function nextDialogRevealRequestId(): number {
  dialogRevealRequestCounter += 1;
  return dialogRevealRequestCounter;
}

function openDocumentPreviewDialog(request: AttachmentPreviewDialogFile) {
  useDocumentPreviewRequest.setState({ request });
}

/** Mounted once at the app root so any chat surface can open a document dialog. */
export function DocumentPreviewDialogHost() {
  const request = useDocumentPreviewRequest((state) => state.request);
  if (request === null) return null;
  const dialogKey = request.roomAttachment
    ? `room:${request.roomAttachment.roomId}:${request.roomAttachment.attachment.id}`
    : `${request.name}:${request.filePath ?? ""}:${request.asset ? JSON.stringify(request.asset) : ""}`;
  return (
    <AttachmentPreviewDialog
      key={dialogKey}
      {...request}
      onClose={() => useDocumentPreviewRequest.setState({ request: null })}
    />
  );
}

function threadActivePanel(threadRef: ScopedThreadRef) {
  return selectActiveRightPanel(
    useRightPanelStore.getState().byThreadKey,
    rightPanelHostRef(threadRef),
  );
}

function buildWorkspaceFileDialogRequest(input: {
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  readonly line?: number | undefined;
  readonly cwd: string | undefined;
  readonly origin?: string | undefined;
  readonly onOpenInRightPanel?: (() => void) | undefined;
}): AttachmentPreviewDialogFile {
  const { name, resolvedPath, resource } = workspaceFileMediaResource({
    threadId: input.threadRef.threadId,
    path: input.path,
    cwd: input.cwd,
  });
  return {
    name,
    mimeType: "application/octet-stream",
    sizeBytes: 0,
    asset: {
      environmentId: input.threadRef.environmentId,
      resource,
    },
    filePath: resolvedPath,
    cwd: input.cwd,
    revealLine: input.line ?? null,
    revealRequestId: nextDialogRevealRequestId(),
    threadRef: input.threadRef,
    origin: input.origin,
    onOpenInRightPanel: input.onOpenInRightPanel,
  };
}

/** Opens a sent attachment beside the chat, or in a dialog while the right panel is busy. */
export function openThreadAttachmentPreview(
  threadRef: ScopedThreadRef,
  attachment: ChatFileAttachment,
  options?: { readonly inSidePanel?: boolean | undefined },
) {
  const club = getClubFilePreviewController();
  if (club !== null) {
    const inSidePanel = options?.inSidePanel ?? isActiveElementInClubSidePanel();
    const openInClubPanel = () => club.openFile({ kind: "attachment", threadRef, attachment });
    if (club.resolveTarget({ inSidePanel }) === "club-panel") {
      openInClubPanel();
      return;
    }
    openDocumentPreviewDialog({
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      asset: { environmentId: threadRef.environmentId, attachmentId: attachment.id },
      htmlRender: attachment.htmlRender === true,
      threadRef,
      ...(club.canOpenInSidePanel() ? { onOpenInRightPanel: openInClubPanel } : {}),
    });
    return;
  }

  const openInPanel = () => useRightPanelStore.getState().openAttachment(threadRef, attachment);
  if (
    attachment.downloadable === false ||
    documentPreviewTarget({ file: attachment, activePanel: threadActivePanel(threadRef) }) ===
      "panel"
  ) {
    openInPanel();
    return;
  }
  openDocumentPreviewDialog({
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    asset: { environmentId: threadRef.environmentId, attachmentId: attachment.id },
    htmlRender: attachment.htmlRender === true,
    threadRef,
    onOpenInRightPanel: openInPanel,
  });
}

/**
 * Opens a workspace file the agent linked to.
 * In Club mode, opens side-by-side in Club's right panel when its slot is free, otherwise opens in
 * the centered dialog reader. In standard T3Code mode, keeps the native right-panel / dialog split.
 */
export function openThreadWorkspaceFilePreview(input: {
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  readonly line?: number | undefined;
  readonly cwd: string | undefined;
  readonly origin?: string | undefined;
  readonly inSidePanel?: boolean | undefined;
}) {
  const { threadRef, path, line, cwd, origin } = input;
  const club = getClubFilePreviewController();
  if (club !== null) {
    const inSidePanel = input.inSidePanel ?? isActiveElementInClubSidePanel();
    const openInClubPanel = () =>
      club.openFile({ kind: "workspace-file", threadRef, path, cwd, line, origin });
    if (club.resolveTarget({ inSidePanel }) === "club-panel") {
      openInClubPanel();
      return;
    }
    openDocumentPreviewDialog(
      buildWorkspaceFileDialogRequest({
        threadRef,
        path,
        line,
        cwd,
        origin,
        ...(club.canOpenInSidePanel() ? { onOpenInRightPanel: openInClubPanel } : {}),
      }),
    );
    return;
  }

  const openInPanel = () => useRightPanelStore.getState().openFile(threadRef, path, line);
  const name = path.split(/[\\/]/).at(-1) || path;
  if (
    cwd === undefined ||
    documentPreviewTarget({ file: { name }, activePanel: threadActivePanel(threadRef) }) === "panel"
  ) {
    openInPanel();
    return;
  }
  openDocumentPreviewDialog(
    buildWorkspaceFileDialogRequest({
      threadRef,
      path,
      line,
      cwd,
      origin,
      onOpenInRightPanel: openInPanel,
    }),
  );
}

/** Opens a Hub group-room attachment in Club's right panel when free, otherwise in the centered dialog. */
export function openRoomAttachmentPreview(
  roomId: string,
  attachment: HubRoomAttachment,
  options?: { readonly inSidePanel?: boolean | undefined },
) {
  const club = getClubFilePreviewController();
  const inSidePanel = options?.inSidePanel ?? isActiveElementInClubSidePanel();
  const openInClubPanel = club
    ? () => club.openFile({ kind: "room-attachment", roomId, attachment })
    : undefined;
  if (club !== null && club.resolveTarget({ inSidePanel }) === "club-panel") {
    openInClubPanel?.();
    return;
  }
  openDocumentPreviewDialog({
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    roomAttachment: { roomId, attachment },
    ...(club !== null && club.canOpenInSidePanel() && openInClubPanel
      ? { onOpenInRightPanel: openInClubPanel }
      : {}),
  });
}

/** Moves the file currently displayed in Club's right panel into the centered dialog reader. */
export function openClubActiveFileInDialog(file: ClubActiveFile) {
  const club = getClubFilePreviewController();
  club?.closeFile();
  const canMoveBack = club?.canOpenInSidePanel() === true;

  if (file.kind === "workspace-file") {
    openDocumentPreviewDialog(
      buildWorkspaceFileDialogRequest({
        threadRef: file.threadRef,
        path: file.path,
        line: file.line,
        cwd: file.cwd,
        origin: file.origin,
        ...(canMoveBack && club
          ? {
              onOpenInRightPanel: () =>
                club.openFile({
                  kind: "workspace-file",
                  threadRef: file.threadRef,
                  path: file.path,
                  cwd: file.cwd,
                  line: file.line,
                  origin: file.origin,
                }),
            }
          : {}),
      }),
    );
    return;
  }

  if (file.kind === "attachment") {
    openDocumentPreviewDialog({
      name: file.attachment.name,
      mimeType: file.attachment.mimeType,
      sizeBytes: file.attachment.sizeBytes,
      asset: {
        environmentId: file.threadRef.environmentId,
        attachmentId: file.attachment.id,
      },
      htmlRender: file.attachment.htmlRender === true,
      threadRef: file.threadRef,
      ...(canMoveBack && club
        ? {
            onOpenInRightPanel: () =>
              club.openFile({
                kind: "attachment",
                threadRef: file.threadRef,
                attachment: file.attachment,
              }),
          }
        : {}),
    });
    return;
  }

  openDocumentPreviewDialog({
    name: file.attachment.name,
    mimeType: file.attachment.mimeType,
    sizeBytes: file.attachment.sizeBytes,
    roomAttachment: { roomId: file.roomId, attachment: file.attachment },
    ...(canMoveBack && club
      ? {
          onOpenInRightPanel: () =>
            club.openFile({
              kind: "room-attachment",
              roomId: file.roomId,
              attachment: file.attachment,
            }),
        }
      : {}),
  });
}
