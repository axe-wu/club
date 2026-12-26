import type { ScopedThreadRef } from "@t3tools/contracts";
import { lazy, Suspense } from "react";

import { preloadChunk, trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import type { PreviewMiniPlayerSource, PreviewMiniPlayerState } from "~/previewMiniPlayerStore";

const loadThreadPreviewMiniPlayer = () =>
  import("./ThreadPreviewMiniPlayer").then((module) => ({
    default: module.ThreadPreviewMiniPlayer,
  }));

const LazyThreadPreviewMiniPlayer = lazy(() => trackRequiredChunkLoad(loadThreadPreviewMiniPlayer));

export function preloadThreadPreviewMiniPlayer(): void {
  preloadChunk(loadThreadPreviewMiniPlayer);
}

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly miniPlayer: PreviewMiniPlayerState;
  readonly workspaceMutationId?: string | null;
  readonly showOpenInPanel?: boolean;
  readonly agentActive?: boolean;
  readonly onExpandBrowser?: ((tabId: string) => void) | undefined;
  readonly onExpandDevice?:
    | ((source: Extract<PreviewMiniPlayerSource, { kind: "device" }>) => void)
    | undefined;
}

export function ThreadPreviewMiniPlayerHost({
  threadRef,
  miniPlayer,
  workspaceMutationId,
  showOpenInPanel,
  agentActive,
  onExpandBrowser,
  onExpandDevice,
}: Props) {
  return (
    <Suspense fallback={null}>
      <LazyThreadPreviewMiniPlayer
        threadRef={threadRef}
        miniPlayer={miniPlayer}
        workspaceMutationId={workspaceMutationId ?? null}
        {...(showOpenInPanel === undefined ? {} : { showOpenInPanel })}
        {...(agentActive === undefined ? {} : { agentActive })}
        {...(onExpandBrowser === undefined ? {} : { onExpandBrowser })}
        {...(onExpandDevice === undefined ? {} : { onExpandDevice })}
      />
    </Suspense>
  );
}
