import { partitionClubHubAttachments } from "@t3tools/client-runtime/club-hub-attachments";
import type { HubRoomAttachment } from "@t3tools/contracts";
import { documentDialogPreviewKind } from "@t3tools/shared/filePreview";
import { DownloadIcon, FileIcon, ImageIcon, RotateCcwIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import type { ExpandedImagePreview } from "../components/chat/ExpandedImagePreview";
import {
  AttachmentPreviewDialog,
  openRoomAttachmentPreview,
} from "../components/files/AttachmentPreviewDialog";
import { AttachmentImage } from "../components/media/AttachmentImage";
import { AttachmentVideoTile } from "../components/media/AttachmentVideoTile";
import { Button } from "../components/ui/button";
import { observeIntersection } from "../lib/observeIntersection";
import { cn } from "../lib/utils";
import { useIsInClubSidePanel } from "./clubFilePreviewController";
import { readClubHubAttachment, useClubHubReconnectEpoch } from "./clubHubStore";
import {
  createBlobCachedFile,
  roomImageCache,
  roomImageCacheKey,
  roomVideoCache,
  roomVideoCacheKey,
  type RoomImageVariant,
} from "./clubRoomImageCache";

const STANDALONE_MAX_HEIGHT = 192;
const STANDALONE_MAX_WIDTH = 320;
const STANDALONE_MIN_WIDTH = 96;
const STANDALONE_MIN_HEIGHT = 72;

function isLocalAttachmentId(attachmentId: string): boolean {
  return attachmentId.startsWith("local:");
}

function getCachedRoomImageUrl(
  roomId: string,
  attachmentId: string,
  variant: RoomImageVariant,
): string | null {
  return roomImageCache.getUri(roomImageCacheKey(roomId, attachmentId, variant));
}

function loadRoomImageUrl(
  roomId: string,
  attachment: HubRoomAttachment,
  variant: RoomImageVariant,
): Promise<string> {
  const key = roomImageCacheKey(roomId, attachment.id, variant);
  return roomImageCache.loadImage(key, async (signal) => {
    const bytes = await readClubHubAttachment(
      {
        roomId,
        attachmentId: attachment.id,
        ...(variant === "thumbnail" ? { variant: "thumbnail" } : {}),
      },
      signal,
    );
    const mimeType = variant === "thumbnail" ? "image/jpeg" : attachment.mimeType;
    return createBlobCachedFile(new Blob([new Uint8Array(bytes)], { type: mimeType }));
  });
}

function resolveStandaloneImageBox(
  attachment: Pick<HubRoomAttachment, "width" | "height">,
): { readonly width: number; readonly height: number } | null {
  if (!attachment.width || !attachment.height) return null;
  const ratio = attachment.width / attachment.height;
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  let height = STANDALONE_MAX_HEIGHT;
  let width = Math.round(height * ratio);
  if (width > STANDALONE_MAX_WIDTH) {
    width = STANDALONE_MAX_WIDTH;
    height = Math.max(STANDALONE_MIN_HEIGHT, Math.round(width / ratio));
  } else if (width < STANDALONE_MIN_WIDTH) {
    width = STANDALONE_MIN_WIDTH;
    height = Math.min(
      STANDALONE_MAX_HEIGHT,
      Math.max(STANDALONE_MIN_HEIGHT, Math.round(width / ratio)),
    );
  }
  return { width, height };
}

function resolveTileVariant(roomId: string, attachment: HubRoomAttachment): RoomImageVariant {
  if (isLocalAttachmentId(attachment.id)) return "original";
  if (getCachedRoomImageUrl(roomId, attachment.id, "original") !== null) return "original";
  return attachment.hasThumbnail ? "thumbnail" : "original";
}

function RoomAttachmentImageTile({
  roomId,
  attachment,
  standalone,
  onOpen,
}: {
  roomId: string;
  attachment: HubRoomAttachment;
  standalone: boolean;
  onOpen: () => void;
}) {
  const [retryCount, setRetryCount] = useState(0);
  return (
    <RoomAttachmentImageTileContent
      key={retryCount}
      roomId={roomId}
      attachment={attachment}
      standalone={standalone}
      onOpen={onOpen}
      onRetry={() => setRetryCount((count) => count + 1)}
    />
  );
}

function RoomAttachmentImageTileContent({
  roomId,
  attachment,
  standalone,
  onOpen,
  onRetry,
}: {
  roomId: string;
  attachment: HubRoomAttachment;
  standalone: boolean;
  onOpen: () => void;
  onRetry: () => void;
}) {
  const gt = useGT();
  const reconnectEpoch = useClubHubReconnectEpoch();
  const variant = resolveTileVariant(roomId, attachment);
  const cacheKey = roomImageCacheKey(roomId, attachment.id, variant);
  const isLocal = isLocalAttachmentId(attachment.id);
  const [visible, setVisible] = useState(
    () =>
      typeof IntersectionObserver === "undefined" ||
      isLocal ||
      roomImageCache.getUri(cacheKey) !== null,
  );
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    readonly key: string;
    readonly attempt: number;
    readonly url: string | null;
    readonly failedAtEpoch: number | null;
    readonly decodeRetried: boolean;
  }>(() => ({
    key: cacheKey,
    attempt: 0,
    url: roomImageCache.getUri(cacheKey),
    failedAtEpoch: null,
    decodeRetried: false,
  }));

  const matched = state.key === cacheKey && state.attempt === attempt;
  const currentUrl = roomImageCache.getUri(cacheKey) ?? (matched ? state.url : null);
  const currentFailed = matched && state.failedAtEpoch === reconnectEpoch;

  const observeVisibility = (element: HTMLDivElement | null) => {
    if (!element || typeof IntersectionObserver === "undefined") return;
    return observeIntersection(
      element,
      (entry) => {
        setVisible(entry.isIntersecting);
      },
      { rootMargin: "200px" },
    );
  };

  // Retain BEFORE loadImage so leaving the viewport or unmounting cancels queued/in-flight downloads.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Hub attachment bytes into an external LRU blob URL cache
  useEffect(() => {
    if (!visible) return;
    const release = roomImageCache.retain(cacheKey);
    const cached = roomImageCache.getUri(cacheKey);
    if (cached !== null) {
      let cancelled = false;
      void Promise.resolve(cached).then((url) => {
        if (!cancelled) {
          setState((current) =>
            current.key === cacheKey &&
            current.attempt === attempt &&
            current.url === url &&
            current.failedAtEpoch === null
              ? current
              : {
                  key: cacheKey,
                  attempt,
                  url,
                  failedAtEpoch: null,
                  decodeRetried: current.key === cacheKey ? current.decodeRetried : false,
                },
          );
        }
      });
      return () => {
        cancelled = true;
        release();
      };
    }
    let cancelled = false;
    const request = isLocal
      ? Promise.reject(new Error("Local preview unavailable"))
      : loadRoomImageUrl(roomId, attachment, variant);
    void request.then(
      (url) => {
        if (!cancelled) {
          setState((current) => ({
            key: cacheKey,
            attempt,
            url,
            failedAtEpoch: null,
            decodeRetried: current.key === cacheKey ? current.decodeRetried : false,
          }));
        }
      },
      () => {
        if (!cancelled) {
          setState((current) => ({
            key: cacheKey,
            attempt,
            url: null,
            failedAtEpoch: reconnectEpoch,
            decodeRetried: current.key === cacheKey ? current.decodeRetried : false,
          }));
        }
      },
    );
    return () => {
      cancelled = true;
      release();
    };
  }, [attachment, attempt, cacheKey, isLocal, reconnectEpoch, roomId, variant, visible]);

  const handleImageError = () => {
    if (currentUrl !== null) {
      roomImageCache.invalidate(cacheKey, currentUrl);
    }
    if (isLocal) {
      setState({
        key: cacheKey,
        attempt,
        url: null,
        failedAtEpoch: reconnectEpoch,
        decodeRetried: true,
      });
      return;
    }
    const alreadyRetried = state.key === cacheKey && state.decodeRetried;
    if (!alreadyRetried) {
      const nextAttempt = attempt + 1;
      setAttempt(nextAttempt);
      setState({
        key: cacheKey,
        attempt: nextAttempt,
        url: null,
        failedAtEpoch: null,
        decodeRetried: true,
      });
      return;
    }
    setState({
      key: cacheKey,
      attempt,
      url: null,
      failedAtEpoch: reconnectEpoch,
      decodeRetried: true,
    });
  };

  const handleManualRetry = () => {
    roomImageCache.invalidate(cacheKey);
    onRetry();
  };

  const standaloneBox = standalone ? resolveStandaloneImageBox(attachment) : null;
  const standaloneStyle = standaloneBox
    ? { width: standaloneBox.width, height: standaloneBox.height }
    : undefined;

  if (currentUrl !== null) {
    return (
      <div
        ref={observeVisibility}
        style={standaloneStyle}
        className={standalone ? "max-w-full" : "size-full"}
      >
        <button
          type="button"
          aria-label={gt("Preview {name}", { name: attachment.name })}
          className={cn(
            "block cursor-zoom-in overflow-hidden rounded-lg bg-background/70",
            standalone && !standaloneBox ? "max-w-full" : "size-full",
          )}
          onClick={onOpen}
        >
          <AttachmentImage
            name={attachment.name}
            mimeType={variant === "thumbnail" ? "image/jpeg" : attachment.mimeType}
            src={currentUrl}
            alt={attachment.name}
            decoding="async"
            loading="lazy"
            onError={handleImageError}
            className={cn(
              "block transform-gpu",
              standalone && !standaloneBox
                ? "h-48 w-auto min-w-24 max-w-full object-contain"
                : standalone
                  ? "size-full object-contain"
                  : "size-full object-cover",
            )}
          />
        </button>
      </div>
    );
  }

  if (currentFailed) {
    return (
      <div
        ref={observeVisibility}
        style={standaloneStyle}
        className={cn(
          "flex flex-col items-center justify-center gap-1 rounded-lg border border-border/70 bg-muted/40 p-2 text-center text-xs text-muted-foreground",
          standalone && !standaloneBox ? "h-32 w-48 max-w-full" : "size-full max-w-full",
        )}
      >
        <span className="max-w-full truncate">{attachment.name}</span>
        <Button type="button" variant="ghost" size="xs" onClick={handleManualRetry}>
          <RotateCcwIcon className="size-3" />
          {gt("Retry")}
        </Button>
      </div>
    );
  }

  return (
    <div
      ref={observeVisibility}
      style={standaloneStyle}
      aria-label={gt("Loading {name}", { name: attachment.name })}
      className={cn(
        "flex items-center justify-center rounded-lg border border-border/60 bg-muted/35 text-muted-foreground",
        standalone && !standaloneBox ? "h-36 w-48 max-w-full" : "size-full max-w-full",
      )}
    >
      <ImageIcon aria-hidden="true" className="size-5 opacity-60" />
    </div>
  );
}

function RoomAttachmentVideoTile({
  roomId,
  attachment,
  onExpand,
}: {
  roomId: string;
  attachment: HubRoomAttachment;
  onExpand: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const [opening, setOpening] = useState(false);
  const cacheKey = roomVideoCacheKey(roomId, attachment.id);
  const [state, setState] = useState<{
    readonly key: string;
    readonly url: string | null;
    readonly failed: boolean;
  }>(() => ({ key: cacheKey, url: roomVideoCache.getUri(cacheKey), failed: false }));
  const url =
    state.key === cacheKey
      ? (state.url ?? roomVideoCache.getUri(cacheKey))
      : roomVideoCache.getUri(cacheKey);
  const failed = state.key === cacheKey ? state.failed : false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the cached file alive until this preview unmounts
  useEffect(() => roomVideoCache.retain(cacheKey), [cacheKey]);

  const load = () =>
    roomVideoCache
      .load(cacheKey, async () => {
        const bytes = await readClubHubAttachment({ roomId, attachmentId: attachment.id });
        return createBlobCachedFile(
          new Blob([new Uint8Array(bytes)], { type: attachment.mimeType }),
        );
      })
      .then(
        (loaded) => {
          setState({ key: cacheKey, url: loaded, failed: false });
          return loaded;
        },
        (cause: unknown) => {
          setState({ key: cacheKey, url: null, failed: true });
          throw cause;
        },
      );

  // Thread videos sign their URL up front and fetch bytes on play; Hub bytes come whole, so
  // they wait until the tile nears the viewport instead of downloading every video in history.
  const observeLoad = (element: HTMLDivElement) => {
    if (url !== null || failed || isLocalAttachmentId(attachment.id)) return;
    return observeIntersection(
      element,
      (entry) => {
        if (entry.isIntersecting) void load().catch(() => undefined);
      },
      { rootMargin: "200px" },
    );
  };

  const expand = (src: string) =>
    onExpand({
      images: [
        {
          src,
          name: attachment.name,
          mimeType: attachment.mimeType,
          type: "video",
          retain: () => roomVideoCache.retain(cacheKey),
        },
      ],
      index: 0,
    });

  const open = () => {
    if (opening || isLocalAttachmentId(attachment.id)) return;
    if (url !== null) {
      expand(url);
      return;
    }
    setOpening(true);
    void load()
      .then(expand, () => undefined)
      .finally(() => setOpening(false));
  };

  return (
    <div ref={observeLoad} className="w-80 max-w-full">
      {failed || opening ? (
        <button
          type="button"
          disabled={opening}
          onClick={open}
          className="flex aspect-[4/3] w-full items-center justify-center gap-2 rounded-2xl bg-black text-sm text-white"
        >
          {opening ? (
            gt("Loading video")
          ) : (
            <>
              <span>{gt("Download failed")}</span>
              <RotateCcwIcon className="size-4" />
              {gt("Retry")}
            </>
          )}
        </button>
      ) : (
        <AttachmentVideoTile
          name={attachment.name}
          src={url}
          sourceFailed={false}
          unavailable={false}
          standalone
          onOpen={open}
        />
      )}
    </div>
  );
}

function useRoomAttachmentDownload(roomId: string, attachment: HubRoomAttachment) {
  const [downloading, setDownloading] = useState(false);
  const [failed, setFailed] = useState(false);
  const download = async () => {
    if (isLocalAttachmentId(attachment.id)) return;
    setDownloading(true);
    setFailed(false);
    try {
      const bytes = await readClubHubAttachment({ roomId, attachmentId: attachment.id });
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
      const link = document.createElement("a");
      link.href = url;
      link.download = attachment.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      setFailed(true);
    } finally {
      setDownloading(false);
    }
  };
  return { downloading, failed, download };
}

export function RoomAttachmentPreviewDialog({
  roomId,
  attachment,
  onClose,
}: {
  roomId: string;
  attachment: HubRoomAttachment;
  onClose: () => void;
}) {
  return (
    <AttachmentPreviewDialog
      name={attachment.name}
      mimeType={attachment.mimeType}
      sizeBytes={attachment.sizeBytes}
      roomAttachment={{ roomId, attachment }}
      onClose={onClose}
    />
  );
}

function RoomAttachmentFileRow({
  roomId,
  attachment,
}: {
  roomId: string;
  attachment: HubRoomAttachment;
}) {
  const gt = useGT();
  const inSidePanel = useIsInClubSidePanel();
  const { downloading, failed, download } = useRoomAttachmentDownload(roomId, attachment);
  const isLocal = isLocalAttachmentId(attachment.id);
  const previewable = !isLocal && documentDialogPreviewKind(attachment) !== null;
  return (
    <div className="flex min-w-0 items-center gap-1">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={isLocal || (!previewable && downloading)}
        onClick={() =>
          previewable
            ? openRoomAttachmentPreview(roomId, attachment, { inSidePanel })
            : void download()
        }
      >
        <FileIcon className="size-4 shrink-0" />
        <span className="min-w-0 truncate">{attachment.name}</span>
      </Button>
      {previewable ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={gt("Download {name}", { name: attachment.name })}
          disabled={downloading}
          onClick={() => void download()}
        >
          <DownloadIcon />
        </Button>
      ) : null}
      {failed ? (
        <span role="alert" className="text-xs text-destructive">
          {gt("Download failed")}
        </span>
      ) : null}
    </div>
  );
}

export function ClubRoomMessageAttachments({
  roomId,
  attachments,
  hasText,
  onExpandImage,
}: {
  roomId: string;
  attachments: ReadonlyArray<HubRoomAttachment>;
  hasText: boolean;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const { images, videos, files } = partitionClubHubAttachments(attachments);
  if (images.length === 0 && videos.length === 0 && files.length === 0) return null;

  const openImagePreview = (attachmentId: string) => {
    const index = images.findIndex((item) => item.id === attachmentId);
    if (index === -1) return;
    onExpandImage({
      images: images.map((image) => {
        const originalKey = roomImageCacheKey(roomId, image.id, "original");
        const thumbnailKey = roomImageCacheKey(roomId, image.id, "thumbnail");
        const originalSrc = roomImageCache.getUri(originalKey);
        const thumbnailSrc = roomImageCache.getUri(thumbnailKey);
        const isLocal = isLocalAttachmentId(image.id);
        return {
          src: originalSrc ?? thumbnailSrc,
          name: image.name,
          mimeType: image.mimeType,
          retain: () => {
            const releaseOriginal = roomImageCache.retain(originalKey);
            const releaseThumb = image.hasThumbnail ? roomImageCache.retain(thumbnailKey) : null;
            return () => {
              releaseOriginal();
              releaseThumb?.();
            };
          },
          ...(isLocal
            ? {}
            : {
                liveSource: {
                  key: originalKey,
                  retain: () => roomImageCache.retain(originalKey),
                  getCached: () => roomImageCache.getUri(originalKey),
                  load: () => loadRoomImageUrl(roomId, image, "original"),
                  invalidate: (expectedUri?: string) =>
                    roomImageCache.invalidate(originalKey, expectedUri),
                },
              }),
        };
      }),
      index,
    });
  };

  const singleImageOnly =
    images.length === 1 && !hasText && videos.length === 0 && files.length === 0;

  return (
    <div className={cn("flex flex-col gap-1.5", hasText && "mt-2")}>
      {images.length === 1 ? (
        <div className={singleImageOnly ? "max-w-full" : "max-w-[260px]"}>
          <RoomAttachmentImageTile
            roomId={roomId}
            attachment={images[0]!}
            standalone
            onOpen={() => openImagePreview(images[0]!.id)}
          />
        </div>
      ) : images.length > 1 ? (
        <div className="grid w-[260px] max-w-full grid-cols-2 gap-1.5">
          {images.map((image) => (
            <div key={image.id} className="aspect-[4/3] overflow-hidden rounded-lg">
              <RoomAttachmentImageTile
                roomId={roomId}
                attachment={image}
                standalone={false}
                onOpen={() => openImagePreview(image.id)}
              />
            </div>
          ))}
        </div>
      ) : null}
      {videos.map((video) => (
        <RoomAttachmentVideoTile
          key={video.id}
          roomId={roomId}
          attachment={video}
          onExpand={onExpandImage}
        />
      ))}
      {files.map((attachment) => (
        <RoomAttachmentFileRow key={attachment.id} roomId={roomId} attachment={attachment} />
      ))}
    </div>
  );
}
