import {
  type ClubHubAttachmentFileCache,
  partitionClubHubAttachments,
} from "@t3tools/client-runtime/club-hub-attachments";
import type { HubRoomAttachment } from "@t3tools/contracts";
import { documentDialogPreviewKind } from "@t3tools/shared/filePreview";
import { videoMimeType } from "@t3tools/shared/video";
import { StackActions, useNavigation } from "@react-navigation/native";
import { Image as ExpoImage } from "expo-image";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import * as Dialog from "../../components/ui/Dialog";
import type {
  FilePreviewItem,
  FilePreviewSource,
} from "../../components/ui/FilePreviewModal.types";
import { PresentationSource } from "../../components/ui/NativePresentation";
import {
  openAttachmentInViewer,
  shareGeneratedAttachment,
  writeGeneratedAttachmentFile,
} from "../../lib/attachmentDownload";
import { readClubHubAttachment, useClubHubReconnectEpoch } from "./clubHubClient";
import {
  mobileRoomAttachmentCacheKey,
  mobileRoomDocumentCache,
  mobileRoomImageCache,
  mobileRoomImageCacheKey,
  mobileRoomVideoCache,
  type MobileRoomImageVariant,
} from "./clubHubImageCache";
import { useClubMobilePalette } from "./clubTheme";
import { resolveMarkdownImageDisplaySize } from "../threads/markdownImageSize";
import { ThreadMarkdownVideo } from "../threads/ThreadMarkdownVideo";
import { ZoomableImagePressable } from "../threads/ZoomableImagePressable";

const SINGLE_IMAGE_MAX_WIDTH = 220;
const GRID_TILE_WIDTH = 106;
const VIDEO_WIDTH = 224;

function isLocalAttachmentId(attachmentId: string): boolean {
  return attachmentId.startsWith("local:");
}

function resolveImageVariant(
  roomId: string,
  attachment: HubRoomAttachment,
): MobileRoomImageVariant {
  if (isLocalAttachmentId(attachment.id)) return "original";
  if (
    mobileRoomImageCache.getUri(mobileRoomImageCacheKey(roomId, attachment.id, "original")) !== null
  ) {
    return "original";
  }
  return attachment.hasThumbnail ? "thumbnail" : "original";
}

function loadRoomImageUri(
  roomId: string,
  attachment: HubRoomAttachment,
  variant: MobileRoomImageVariant,
): Promise<string> {
  const key = mobileRoomImageCacheKey(roomId, attachment.id, variant);
  return mobileRoomImageCache.loadImage(key, async (signal) => {
    const bytes = await readClubHubAttachment(
      {
        roomId,
        attachmentId: attachment.id,
        ...(variant === "thumbnail" ? { variant: "thumbnail" } : {}),
      },
      signal,
    );
    const targetAttachment =
      variant === "thumbnail"
        ? { name: `${attachment.id}.jpg`, mimeType: "image/jpeg" }
        : attachment;
    return writeGeneratedAttachmentFile({ bytes, attachment: targetAttachment });
  });
}

function loadRoomAttachmentUri(
  cache: ClubHubAttachmentFileCache,
  roomId: string,
  attachment: HubRoomAttachment,
): Promise<string> {
  return cache.load(mobileRoomAttachmentCacheKey(roomId, attachment.id), () =>
    readClubHubAttachment(
      { roomId, attachmentId: attachment.id },
      new AbortController().signal,
    ).then((bytes) => writeGeneratedAttachmentFile({ bytes, attachment })),
  );
}

/** Resolves a Hub non-image attachment to a cache file, retaining it while mounted. */
function useRoomAttachmentFile(
  cache: ClubHubAttachmentFileCache,
  roomId: string,
  attachment: HubRoomAttachment,
): { readonly uri: string | null; readonly failed: boolean } {
  const cacheKey = mobileRoomAttachmentCacheKey(roomId, attachment.id);
  const isLocal = isLocalAttachmentId(attachment.id);
  const [state, setState] = useState<{
    readonly key: string;
    readonly uri: string | null;
    readonly failed: boolean;
  }>(() => ({ key: cacheKey, uri: cache.getUri(cacheKey), failed: false }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains and loads Hub attachment bytes into an external LRU file cache
  useEffect(() => {
    const release = cache.retain(cacheKey);
    const cached = cache.getUri(cacheKey);
    if (cached !== null) {
      let cancelled = false;
      void Promise.resolve(cached).then((uri) => {
        if (!cancelled) {
          setState((current) =>
            current.key === cacheKey && current.uri === uri && !current.failed
              ? current
              : { key: cacheKey, uri, failed: false },
          );
        }
      });
      return () => {
        cancelled = true;
        release();
      };
    }
    if (isLocal) {
      return release;
    }
    let cancelled = false;
    void loadRoomAttachmentUri(cache, roomId, attachment).then(
      (uri) => {
        if (!cancelled) setState({ key: cacheKey, uri, failed: false });
      },
      () => {
        if (!cancelled) setState({ key: cacheKey, uri: null, failed: true });
      },
    );
    return () => {
      cancelled = true;
      release();
    };
  }, [attachment, cache, cacheKey, isLocal, roomId]);

  return state.key === cacheKey
    ? { uri: state.uri ?? cache.getUri(cacheKey), failed: state.failed }
    : { uri: cache.getUri(cacheKey), failed: false };
}

function roomImageSourceIdentifier(roomId: string, attachmentId: string): string {
  return `club-hub-image:${roomId}:${attachmentId}`;
}

function HubAttachmentImageTile({
  roomId,
  attachment,
  single,
  onPressPreview,
}: {
  readonly roomId: string;
  readonly attachment: HubRoomAttachment;
  readonly single: boolean;
  readonly onPressPreview: () => void;
}) {
  const [retryCount, setRetryCount] = useState(0);
  return (
    <HubAttachmentImageTileContent
      key={retryCount}
      roomId={roomId}
      attachment={attachment}
      single={single}
      onPressPreview={onPressPreview}
      onRetry={() => setRetryCount((count) => count + 1)}
    />
  );
}

function HubAttachmentImageTileContent({
  roomId,
  attachment,
  single,
  onPressPreview,
  onRetry,
}: {
  readonly roomId: string;
  readonly attachment: HubRoomAttachment;
  readonly single: boolean;
  readonly onPressPreview: () => void;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const reconnectEpoch = useClubHubReconnectEpoch();
  const variant = resolveImageVariant(roomId, attachment);
  const cacheKey = mobileRoomImageCacheKey(roomId, attachment.id, variant);
  const isLocal = isLocalAttachmentId(attachment.id);
  const [attempt, setAttempt] = useState(0);
  const [loadedSize, setLoadedSize] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [state, setState] = useState<{
    readonly key: string;
    readonly attempt: number;
    readonly uri: string | null;
    readonly failedAtEpoch: number | null;
    readonly decodeRetried: boolean;
  }>(() => ({
    key: cacheKey,
    attempt: 0,
    uri: mobileRoomImageCache.getUri(cacheKey),
    failedAtEpoch: null,
    decodeRetried: false,
  }));

  const matched = state.key === cacheKey && state.attempt === attempt;
  const currentUri = mobileRoomImageCache.getUri(cacheKey) ?? (matched ? state.uri : null);
  const currentFailed = matched && state.failedAtEpoch === reconnectEpoch;

  // Retain BEFORE loadImage so offscreen unmount cancels queued/in-flight downloads cleanly.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Hub image bytes into an external LRU file cache
  useEffect(() => {
    const release = mobileRoomImageCache.retain(cacheKey);
    const cached = mobileRoomImageCache.getUri(cacheKey);
    if (cached !== null) {
      let cancelled = false;
      void Promise.resolve(cached).then((uri) => {
        if (!cancelled) {
          setState((current) =>
            current.key === cacheKey &&
            current.attempt === attempt &&
            current.uri === uri &&
            current.failedAtEpoch === null
              ? current
              : {
                  key: cacheKey,
                  attempt,
                  uri,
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
      : loadRoomImageUri(roomId, attachment, variant);
    void request.then(
      (uri) => {
        if (!cancelled) {
          setState((current) => ({
            key: cacheKey,
            attempt,
            uri,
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
            uri: null,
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
  }, [attachment, attempt, cacheKey, isLocal, reconnectEpoch, roomId, variant]);

  const handleImageError = () => {
    if (currentUri !== null) {
      mobileRoomImageCache.invalidate(cacheKey, currentUri);
    }
    if (isLocal) {
      setState({
        key: cacheKey,
        attempt,
        uri: null,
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
        uri: null,
        failedAtEpoch: null,
        decodeRetried: true,
      });
      return;
    }
    setState({
      key: cacheKey,
      attempt,
      uri: null,
      failedAtEpoch: reconnectEpoch,
      decodeRetried: true,
    });
  };

  const handleManualRetry = () => {
    mobileRoomImageCache.invalidate(cacheKey);
    onRetry();
  };

  const knownDimensions =
    attachment.width && attachment.height
      ? { width: attachment.width, height: attachment.height }
      : loadedSize;

  const singleDisplaySize =
    single && knownDimensions !== null
      ? resolveMarkdownImageDisplaySize({
          sourceWidth: knownDimensions.width,
          sourceHeight: knownDimensions.height,
          availableWidth: SINGLE_IMAGE_MAX_WIDTH,
        })
      : null;

  const frameStyle = single
    ? (singleDisplaySize ?? { width: SINGLE_IMAGE_MAX_WIDTH, aspectRatio: 1.3 })
    : styles.gridTile;

  if (currentUri !== null) {
    const sourceIdentifier = roomImageSourceIdentifier(roomId, attachment.id);
    return (
      <PresentationSource identifier={sourceIdentifier}>
        <ZoomableImagePressable
          accessibilityRole="imagebutton"
          accessibilityLabel={gt("Preview {name}", { name: attachment.name })}
          onPress={onPressPreview}
          style={[frameStyle, styles.imageFrame, { backgroundColor: palette.surfaceRaised }]}
        >
          <ExpoImage
            source={{ uri: currentUri }}
            cachePolicy="memory-disk"
            style={styles.fill}
            contentFit={single ? "contain" : "cover"}
            onLoad={(event) => {
              if (single && (!attachment.width || !attachment.height)) {
                setLoadedSize(event.source);
              }
            }}
            onError={handleImageError}
          />
        </ZoomableImagePressable>
      </PresentationSource>
    );
  }

  if (currentFailed) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Reload {name}", { name: attachment.name })}
        onPress={handleManualRetry}
        style={[
          frameStyle,
          styles.imagePlaceholder,
          { backgroundColor: palette.surfaceRaised, borderColor: palette.hair },
        ]}
      >
        <SymbolView name="arrow.clockwise" size={16} tintColor={palette.muted} />
        <Text numberOfLines={1} style={[styles.failedLabel, { color: palette.muted }]}>
          {gt("Tap to retry")}
        </Text>
      </Pressable>
    );
  }

  return (
    <View
      accessibilityLabel={gt("Loading {name}", { name: attachment.name })}
      style={[
        frameStyle,
        styles.imagePlaceholder,
        { backgroundColor: palette.surfaceRaised, borderColor: palette.hair },
      ]}
    >
      <AppActivityIndicator />
    </View>
  );
}

function HubAttachmentVideoTile({
  roomId,
  attachment,
}: {
  readonly roomId: string;
  readonly attachment: HubRoomAttachment;
}) {
  const [retryCount, setRetryCount] = useState(0);
  return (
    <HubAttachmentVideoTileContent
      key={retryCount}
      roomId={roomId}
      attachment={attachment}
      onRetry={() => setRetryCount((count) => count + 1)}
    />
  );
}

function HubAttachmentVideoTileContent({
  roomId,
  attachment,
  onRetry,
}: {
  readonly roomId: string;
  readonly attachment: HubRoomAttachment;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const { uri, failed } = useRoomAttachmentFile(mobileRoomVideoCache, roomId, attachment);

  if (uri !== null) {
    const sourceIdentifier = `club-hub-video:${roomId}:${attachment.id}`;
    const mimeType = videoMimeType(attachment) ?? attachment.mimeType;
    return (
      <PresentationSource identifier={sourceIdentifier} style={styles.videoFrame}>
        <ThreadMarkdownVideo
          source={{
            type: "media",
            name: attachment.name,
            mimeType,
            uri,
            sourceIdentifier,
            actionsSource: { name: attachment.name, mimeType, uri, sourceIdentifier },
          }}
          thumbnailKey={JSON.stringify(["club-hub-video", roomId, attachment.id])}
          // The room list has no visibility tracking, so keep the poster and playback enabled.
          thumbnailVisible
          borderRadius={20}
        />
      </PresentationSource>
    );
  }

  if (failed) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Reload {name}", { name: attachment.name })}
        onPress={onRetry}
        style={[styles.videoFrame, styles.videoPlaceholder]}
      >
        <SymbolView name="arrow.clockwise" size={16} tintColor="#ffffff" />
        <Text numberOfLines={1} style={[styles.failedLabel, styles.videoPlaceholderLabel]}>
          {gt("Tap to retry")}
        </Text>
      </Pressable>
    );
  }

  return (
    <View
      accessibilityLabel={gt("Loading {name}", { name: attachment.name })}
      style={[styles.videoFrame, styles.videoPlaceholder]}
    >
      <AppActivityIndicator color="#ffffff" />
    </View>
  );
}

/** 文档在应用内预览，其余交给系统查看或分享；房间消息与群任务交付物共用。 */
export function useOpenClubHubAttachment(roomId: string) {
  const gt = useGT();
  const navigation = useNavigation();
  return async (attachment: HubRoomAttachment) => {
    if (isLocalAttachmentId(attachment.id)) return;
    try {
      if (documentDialogPreviewKind(attachment) !== null) {
        const localUri = await loadRoomAttachmentUri(mobileRoomDocumentCache, roomId, attachment);
        navigation.dispatch(
          StackActions.push("ThreadAttachment", {
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: String(attachment.sizeBytes),
            localUri,
          }),
        );
        return;
      }
      const signal = new AbortController().signal;
      const bytes = await readClubHubAttachment({ roomId, attachmentId: attachment.id }, signal);
      await openAttachmentInViewer({ bytes, attachment, signal }).catch(async () => {
        if (!(await shareGeneratedAttachment({ bytes, attachment, signal }))) {
          Dialog.alert(gt("Unable to open attachment"));
        }
      });
    } catch {
      Dialog.alert(gt("Download failed"), gt("Please try again later."));
    }
  };
}

function HubAttachmentFileRow({
  roomId,
  attachment,
}: {
  readonly roomId: string;
  readonly attachment: HubRoomAttachment;
}) {
  const palette = useClubMobilePalette();
  const openAttachment = useOpenClubHubAttachment(roomId);
  const [downloading, setDownloading] = useState(false);
  const isLocal = isLocalAttachmentId(attachment.id);
  const open = async () => {
    if (isLocal) return;
    setDownloading(true);
    await openAttachment(attachment);
    setDownloading(false);
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={attachment.name}
      style={styles.attachmentRow}
      disabled={isLocal || downloading}
      onPress={() => void open()}
    >
      {downloading ? (
        <ActivityIndicator size="small" color={palette.muted} />
      ) : (
        <SymbolView name="doc" size={16} tintColor={palette.muted} />
      )}
      <Text numberOfLines={1} style={{ flexShrink: 1, color: palette.ink }}>
        {attachment.name}
      </Text>
    </Pressable>
  );
}

function buildHubPreviewItem(roomId: string, image: HubRoomAttachment): FilePreviewItem {
  const originalKey = mobileRoomImageCacheKey(roomId, image.id, "original");
  const thumbnailKey = mobileRoomImageCacheKey(roomId, image.id, "thumbnail");
  const cachedOriginal = mobileRoomImageCache.getUri(originalKey);
  const cachedThumbnail = mobileRoomImageCache.getUri(thumbnailKey);
  const fallbackUri = cachedOriginal ?? cachedThumbnail ?? undefined;
  const sourceIdentifier = roomImageSourceIdentifier(roomId, image.id);
  const isLocal = isLocalAttachmentId(image.id);

  return {
    kind: "image",
    name: image.name,
    mimeType: image.mimeType,
    sourceIdentifier,
    hubPreview: {
      key: originalKey,
      fallbackUri,
      resolve: async (signal) => {
        const releaseOriginal = mobileRoomImageCache.retain(originalKey);
        const releaseThumb = image.hasThumbnail ? mobileRoomImageCache.retain(thumbnailKey) : null;
        const releaseAll = () => {
          releaseOriginal();
          releaseThumb?.();
        };
        const onAbort = () => releaseAll();
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          const cached = mobileRoomImageCache.getUri(originalKey);
          if (cached !== null) {
            return { uri: cached, dispose: releaseAll };
          }
          if (isLocal) {
            if (fallbackUri) return { uri: fallbackUri, dispose: releaseAll };
            throw new Error("Local preview unavailable");
          }
          const uri = await loadRoomImageUri(roomId, image, "original");
          return { uri, dispose: releaseAll };
        } catch (error) {
          releaseAll();
          throw error;
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      },
    },
  };
}

export function ClubHubMessageAttachments({
  roomId,
  attachments,
  hasText,
  onPressPreviewImage,
}: {
  readonly roomId: string;
  readonly attachments: ReadonlyArray<HubRoomAttachment>;
  readonly hasText: boolean;
  readonly onPressPreviewImage: (source: FilePreviewSource) => void;
}) {
  const { images, videos, files } = partitionClubHubAttachments(attachments);
  if (images.length === 0 && videos.length === 0 && files.length === 0) return null;

  const openPreview = (target: HubRoomAttachment) => {
    const gallery = images.map((image) => buildHubPreviewItem(roomId, image));
    const selectedIndex = images.findIndex((image) => image.id === target.id);
    const selected = gallery[selectedIndex] ?? buildHubPreviewItem(roomId, target);
    onPressPreviewImage({
      ...selected,
      ...(gallery.length > 1 ? { gallery } : {}),
    });
  };

  return (
    <View style={[styles.container, hasText && styles.containerWithText]}>
      {images.length === 1 ? (
        <HubAttachmentImageTile
          roomId={roomId}
          attachment={images[0]!}
          single
          onPressPreview={() => openPreview(images[0]!)}
        />
      ) : images.length > 1 ? (
        <View style={styles.grid}>
          {images.map((image) => (
            <HubAttachmentImageTile
              key={image.id}
              roomId={roomId}
              attachment={image}
              single={false}
              onPressPreview={() => openPreview(image)}
            />
          ))}
        </View>
      ) : null}
      {videos.map((attachment) => (
        <HubAttachmentVideoTile key={attachment.id} roomId={roomId} attachment={attachment} />
      ))}
      {files.map((attachment) => (
        <HubAttachmentFileRow key={attachment.id} roomId={roomId} attachment={attachment} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 6 },
  containerWithText: { marginTop: 6 },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    maxWidth: GRID_TILE_WIDTH * 2 + 6,
  },
  gridTile: {
    width: GRID_TILE_WIDTH,
    aspectRatio: 4 / 3,
  },
  imageFrame: {
    borderRadius: 12,
    overflow: "hidden",
  },
  fill: {
    width: "100%",
    height: "100%",
  },
  imagePlaceholder: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingHorizontal: 8,
  },
  failedLabel: {
    fontSize: CLUB_FONT_SIZE.caption,
  },
  videoFrame: {
    width: VIDEO_WIDTH,
    maxWidth: "100%",
  },
  videoPlaceholder: {
    aspectRatio: 16 / 9,
    borderRadius: 20,
    backgroundColor: "#000000",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  videoPlaceholderLabel: {
    color: "rgba(255, 255, 255, 0.7)",
  },
  attachmentRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: Platform.OS === "android" ? 48 : 44,
  },
});
