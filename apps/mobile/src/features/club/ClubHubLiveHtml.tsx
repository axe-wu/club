import type { ClubHubLiveHtmlRender } from "@t3tools/client-runtime/club-hub-attachments";
import { T } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { HtmlRenderWebView } from "../threads/HtmlRenderWebView";
import { ClubHubMessageAttachments } from "./ClubHubRoomAttachments";
import { ClubText as Text } from "./ClubText";
import { useClubMobilePalette } from "./clubTheme";

const LIVE_HTML_HEIGHT = 420;

/**
 * An Agent's html_render page in a Hub reply, opened live from the Owner's computer through the
 * Hub relay so every reader can tap and scroll it. Falls back to the page's screenshot when the
 * computer is offline or the page does not load.
 */
export function ClubHubLiveHtml(props: {
  readonly roomId: string;
  readonly render: ClubHubLiveHtmlRender;
  readonly onPressPreviewImage: (source: FilePreviewSource) => void;
}) {
  const palette = useClubMobilePalette();
  const [failed, setFailed] = useState(false);
  const [fittedHeight, setFittedHeight] = useState<number | null>(null);
  if (failed) {
    return props.render.screenshot ? (
      <ClubHubMessageAttachments
        roomId={props.roomId}
        attachments={[props.render.screenshot]}
        hasText
        onPressPreviewImage={props.onPressPreviewImage}
      />
    ) : (
      <Text style={{ color: palette.muted, fontSize: 12 }}>
        <T>Page unavailable</T>
      </Text>
    );
  }
  return (
    <View
      testID="club-hub-live-html"
      style={{
        height: fittedHeight ?? LIVE_HTML_HEIGHT,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: palette.hair,
        overflow: "hidden",
        marginTop: 6,
      }}
    >
      <HtmlRenderWebView
        uri={props.render.url}
        title={props.render.title}
        nested
        onLoadError={() => setFailed(true)}
        onFit={(fit) =>
          setFittedHeight(fit.scale < 1 ? Math.min(fit.height, LIVE_HTML_HEIGHT) : null)
        }
      />
    </View>
  );
}
