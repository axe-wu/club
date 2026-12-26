import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  htmlRenderFileName,
  htmlRenderFrameHeight,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  type HtmlRenderReference,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import {
  Modal,
  Platform,
  Pressable,
  StatusBar,
  View,
  useWindowDimensions,
  type ColorValue,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { mobileHtmlRenderTheme } from "../../lib/htmlRenderTheme";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import {
  HTML_RENDER_FIT_SCRIPT,
  readHtmlRenderFitMessage,
  type HtmlRenderFit,
} from "./htmlRenderFit";

const ROW_BOTTOM_MARGIN = 8;
const ACTION_ROW_HEIGHT = 32;
const FULL_SCREEN_GUTTER = 16;

function useHtmlRenderTheme() {
  const { themeId, themeAppearance, themeVariables, systemColorsActive } =
    useAppearancePreferences();
  return mobileHtmlRenderTheme({
    themeId,
    appearance: themeAppearance,
    variables: themeVariables,
    systemColors: systemColorsActive,
    platform: Platform.OS,
  });
}

function postTheme(view: WebView<object> | null, theme: HtmlRenderTheme) {
  view?.injectJavaScript(
    `window.postMessage(${JSON.stringify(htmlRenderThemeMessage(theme))}, "*"); true;`,
  );
}

type Overflow = { readonly x: boolean; readonly y: boolean };

const NO_OVERFLOW: Overflow = { x: false, y: false };

const withoutFragment = (url: string) => url.split("#", 1)[0];

export function HtmlRenderWebView(props: {
  readonly uri: string;
  readonly title: string;
  readonly nested: boolean;
  readonly onLoadError?: () => void;
  readonly onFit?: (fit: HtmlRenderFit) => void;
}) {
  const theme = useHtmlRenderTheme();
  const [initialTheme] = useState(theme);
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [overflow, setOverflow] = useState(NO_OVERFLOW);
  const webView = useRef<WebView<object>>(null);
  const crashes = useRef(0);
  const shownTheme = useRef<HtmlRenderTheme | null>(null);
  const source = { uri: props.uri + htmlRenderThemeFragment(initialTheme) };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts theme changes into the already loaded WebView
  useEffect(() => {
    if (shownTheme.current === null || shownTheme.current === theme) return;
    shownTheme.current = theme;
    postTheme(webView.current, theme);
  }, [theme]);
  const restart = () => {
    crashes.current += 1;
    if (crashes.current > 1) {
      props.onLoadError?.();
      return;
    }
    shownTheme.current = null;
    setLoaded(false);
    setOverflow(NO_OVERFLOW);
    setGeneration((value) => value + 1);
  };
  const scrollable = !props.nested || overflow.x || overflow.y;
  return (
    <View
      style={
        props.nested
          ? { flex: 1 }
          : {
              flex: 1,
              paddingHorizontal: FULL_SCREEN_GUTTER,
              backgroundColor: theme.variables["--background"],
            }
      }
    >
      <WebView<object>
        key={generation}
        ref={webView}
        source={source}
        accessibilityLabel={props.title}
        style={{ flex: 1, backgroundColor: "transparent" }}
        allowsInlineMediaPlayback
        contentInsetAdjustmentBehavior={props.nested ? "never" : "automatic"}
        bounces={!props.nested}
        showsVerticalScrollIndicator={!props.nested}
        showsHorizontalScrollIndicator={!props.nested}
        scrollEnabled={scrollable}
        decelerationRate={webViewDecelerationRate}
        // Android's patched WebView always keeps horizontal drags. Only pages
        // with vertical overflow hold vertical drags until they reach an edge.
        nestedScrollEnabled={props.nested && overflow.y}
        overScrollMode={props.nested ? "never" : "always"}
        onShouldStartLoadWithRequest={(request) =>
          request.isTopFrame === false ||
          withoutFragment(request.url) === withoutFragment(props.uri)
        }
        onOpenWindow={(event) => {
          const url = event.nativeEvent.targetUrl;
          if (/^https?:/i.test(url)) void tryOpenExternalUrl(url, "html-render");
        }}
        onLoadEnd={() => {
          setLoaded(true);
          shownTheme.current = theme;
          if (theme !== initialTheme) postTheme(webView.current, theme);
        }}
        onError={props.onLoadError}
        onHttpError={props.onLoadError}
        onContentProcessDidTerminate={restart}
        onRenderProcessGone={restart}
        injectedJavaScript={HTML_RENDER_FIT_SCRIPT}
        onMessage={(event: WebViewMessageEvent) => {
          const fit = readHtmlRenderFitMessage(event.nativeEvent.data);
          if (fit === null) return;
          setOverflow({ x: fit.x, y: fit.y });
          props.onFit?.(fit);
        }}
      />
      {loaded ? null : (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator />
        </View>
      )}
    </View>
  );
}

export function ThreadHtmlRender(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly render: HtmlRenderReference;
  readonly frameWidth: number;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { attachmentId, title } = props.render;
  // The WebView reports a new fit after resize, and LegendList measures the row's layout.
  const [fittedHeight, setFittedHeight] = useState<number>();
  const scaled = fittedHeight !== undefined;
  const height = htmlRenderFrameHeight(props.render, props.frameWidth, fittedHeight);
  const fileName = htmlRenderFileName(title);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  const asset = useAssetUrlState(props.environmentId, resource);
  const refresh = useRefreshAssetUrl(props.environmentId, resource);
  // Signed URLs are re-minted periodically; following them would reload the page.
  const [uri, setUri] = useState<string | null>(null);
  if (uri === null && asset._tag === "Success") setUri(asset.url);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const handleLoadError = () => {
    if (retried.current) {
      setFailed(true);
      return;
    }
    retried.current = true;
    void refresh().then((next) => {
      if (next === null) setFailed(true);
      else if (next !== uri) setUri(next);
      else setAttempt((value) => value + 1);
    });
  };

  // A page scaled down to fit opens sideways, where it has room to read at full size.
  const openFullScreen = () =>
    navigation.navigate("ThreadAttachment", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      attachmentId,
      name: fileName,
      mimeType: "text/html",
      sizeBytes: "0",
      htmlRender: "1",
      ...(scaled ? { landscape: "1" as const } : {}),
    });

  return (
    <View style={{ marginBottom: ROW_BOTTOM_MARGIN }}>
      <View style={{ height: ACTION_ROW_HEIGHT }} className="flex-row items-start justify-end">
        {uri !== null && !failed ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Open {title}", { title })}
            hitSlop={8}
            className="h-7 w-7 items-center justify-center rounded-full border border-border/60 bg-card/80"
            onPress={openFullScreen}
          >
            <SymbolView
              name="arrow.up.left.and.arrow.down.right"
              size={12}
              tintColor={props.iconColor}
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
      <View style={{ height }}>
        {uri !== null && !failed ? (
          <HtmlRenderWebView
            key={`${uri}:${attempt}`}
            uri={uri}
            title={title}
            nested
            onLoadError={handleLoadError}
            onFit={(fit) => setFittedHeight(fit.scale < 1 ? fit.height : undefined)}
          />
        ) : failed || asset._tag === "Failure" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Reload {title}", { title })}
            className="flex-1 items-center justify-center"
            onPress={() => {
              retried.current = false;
              setFailed(false);
              if (uri === null) void refresh().then((next) => next !== null && setUri(next));
            }}
          >
            <Text className="text-sm text-foreground-muted">
              <T>Page unavailable</T>
            </Text>
          </Pressable>
        ) : (
          <View className="flex-1 items-center justify-center">
            <AppActivityIndicator />
          </View>
        )}
        {uri !== null && !failed && scaled ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("View {title} in landscape", { title })}
            onPress={openFullScreen}
            className="absolute bottom-2 right-2 z-10 flex-row items-center gap-1.5 rounded-full bg-black/60 py-1.5 pl-2 pr-2.5"
          >
            <SymbolView
              name="rectangle.landscape.rotate"
              size={13}
              tintColor="#ffffff"
              type="monochrome"
            />
            <Text className="text-xs font-medium text-white">
              <T>Landscape</T>
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/**
 * A full-screen page with a sideways view: the app is portrait-only, so landscape turns the page
 * itself a quarter turn to fill the screen, with the notch and home indicator kept clear.
 */
export function HtmlRenderFullScreen(props: {
  readonly uri: string;
  readonly title: string;
  readonly initialLandscape: boolean;
  readonly onLoadError: () => void;
}) {
  const gt = useGT();
  const [landscape, setLandscape] = useState(props.initialLandscape);
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const theme = useHtmlRenderTheme();
  return (
    <View style={{ flex: 1 }}>
      <HtmlRenderWebView
        uri={props.uri}
        title={props.title}
        nested={false}
        onLoadError={props.onLoadError}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("View in landscape")}
        onPress={() => setLandscape(true)}
        style={{ bottom: insets.bottom + 16 }}
        className="absolute right-4 h-11 w-11 items-center justify-center rounded-full bg-black/60"
      >
        <SymbolView
          name="rectangle.landscape.rotate"
          size={18}
          tintColor="#ffffff"
          type="monochrome"
        />
      </Pressable>
      <Modal
        visible={landscape}
        animationType="fade"
        statusBarTranslucent
        navigationBarTranslucent
        supportedOrientations={["portrait"]}
        onRequestClose={() => setLandscape(false)}
      >
        <StatusBar hidden={landscape} />
        <View style={{ flex: 1, backgroundColor: theme.variables["--background"] }}>
          <View
            style={{
              position: "absolute",
              width: window.height,
              height: window.width,
              left: (window.width - window.height) / 2,
              top: (window.height - window.width) / 2,
              // The page's left edge sits at the phone's top, under the notch.
              paddingLeft: insets.top,
              paddingRight: insets.bottom,
              transform: [{ rotate: "90deg" }],
            }}
          >
            <HtmlRenderWebView
              uri={props.uri}
              title={props.title}
              nested={false}
              onLoadError={props.onLoadError}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Exit landscape")}
              hitSlop={8}
              onPress={() => setLandscape(false)}
              style={{ right: insets.bottom + 12 }}
              className="absolute top-3 h-9 flex-row items-center gap-1.5 rounded-full bg-black/60 pl-2.5 pr-3"
            >
              <SymbolView name="xmark" size={13} tintColor="#ffffff" type="monochrome" />
              <Text className="text-xs font-medium text-white">
                <T>Exit landscape</T>
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}
