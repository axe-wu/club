import { View } from "react-native";

import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import { useContentTopInset } from "../../components/ui/useBarInset";
import type { MediaVideoPreviewSource } from "../../lib/videoPreviewSource";

export function WorkspaceFileVideoPreview(props: {
  readonly name: string;
  readonly thumbnailKey: string;
  readonly uri: string | null;
  readonly source: MediaVideoPreviewSource | null;
  readonly resolvePlaybackUri: () => Promise<string | null>;
}) {
  const uri = props.uri;
  const headerInset = useContentTopInset();

  return (
    <View
      className="flex-1 items-center justify-center bg-sheet p-4"
      style={headerInset > 0 ? { paddingTop: headerInset + 16 } : undefined}
    >
      <MediaVideoPlayer
        uri={uri}
        resolvePlaybackUri={props.resolvePlaybackUri}
        name={props.name}
        thumbnailKey={props.thumbnailKey}
        fitToVideo
        actionsSource={props.source?.actionsSource}
      />
    </View>
  );
}
