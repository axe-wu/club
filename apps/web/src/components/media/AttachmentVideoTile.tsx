import { cn } from "~/lib/utils";

import type { MediaActionSource } from "./MediaActions";
import { MediaVideoPlayer } from "./MediaVideoPlayer";

// Drawn inside the media so dark screenshots keep an edge on the dark background.
export const MEDIA_EDGE_CLASS_NAME =
  "relative after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

/**
 * A sent video attachment: a 4:3 poster that opens the expanded player. Thread messages and
 * group rooms share it so a video looks and behaves the same wherever it was sent.
 */
export function AttachmentVideoTile({
  name,
  src,
  sourceFailed,
  unavailable,
  standalone = false,
  cornerClassName,
  onOpen,
  onRetry,
  actionsSource,
}: {
  readonly name: string;
  readonly src: string | null;
  readonly sourceFailed: boolean;
  /** Nothing can ever load, so the tile shows only the file name. */
  readonly unavailable: boolean;
  readonly standalone?: boolean;
  readonly cornerClassName?: string | undefined;
  readonly onOpen: () => void;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
  readonly actionsSource?: MediaActionSource | undefined;
}) {
  if (unavailable) {
    return (
      <div
        className={cn(
          "flex aspect-[4/3] w-full items-center justify-center bg-black px-2 py-3 text-center text-2xs text-white/70",
          standalone
            ? cn(MEDIA_EDGE_CLASS_NAME, "rounded-2xl", cornerClassName)
            : "rounded-lg border border-border/80",
        )}
      >
        {name}
      </div>
    );
  }

  const player = (
    <MediaVideoPlayer
      src={src}
      sourceFailed={sourceFailed}
      label={name}
      preload="visible"
      onOpen={onOpen}
      className="block aspect-[4/3] w-full"
      videoClassName={cn(
        "aspect-auto size-full",
        !standalone && "rounded-lg border border-border/80",
      )}
      stateClassName={cn(
        "aspect-auto min-h-full bg-black text-white",
        !standalone && "rounded-lg border border-border/80",
      )}
      onRetry={onRetry}
      actionsSource={actionsSource}
    />
  );
  return standalone ? (
    <div className={cn(MEDIA_EDGE_CLASS_NAME, "overflow-hidden rounded-2xl", cornerClassName)}>
      {player}
    </div>
  ) : (
    player
  );
}
