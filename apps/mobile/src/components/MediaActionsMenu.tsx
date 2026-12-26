import { MenuView } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import type { ReactElement } from "react";
import { Platform, View, type PressableProps, type StyleProp, type ViewStyle } from "react-native";

import type { useMediaActions } from "../state/mediaActions";
import { SymbolView } from "./ui/AppSymbol";
import { Menu } from "./ui/Menu";

export interface MediaMenuExtraAction {
  readonly id: string;
  readonly title: string;
  readonly image?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly run: () => void;
}

export function MediaActionsMenu(props: {
  readonly media: ReturnType<typeof useMediaActions>;
  readonly extraActions?: ReadonlyArray<MediaMenuExtraAction> | undefined;
  readonly inModal?: boolean;
  readonly children?: ReactElement<PressableProps>;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const gt = useGT();
  const extraActions = props.extraActions ?? [];
  const combinedActions = [
    ...props.media.actions.map(({ id, title, disabled, run }) => ({
      id,
      title,
      image: undefined as string | undefined,
      disabled: disabled ?? false,
      run,
    })),
    ...extraActions.map(({ id, title, image, disabled, run }) => ({
      id,
      title,
      image,
      disabled: disabled ?? false,
      run,
    })),
  ];
  if (combinedActions.length === 0) return props.children ?? null;
  // Android's normal anchored menu lives in the app-root portal, behind native modals.
  const nativeAndroidMenu = props.inModal && Platform.OS === "android";
  const MediaMenu = nativeAndroidMenu ? MenuView : Menu;
  return (
    <MediaMenu
      title={props.media.title}
      style={props.style}
      shouldOpenOnLongPress={props.children !== undefined}
      actions={combinedActions.map(({ id, title, image, disabled }) => ({
        id,
        title,
        ...(image ? { image } : {}),
        attributes: { disabled },
      }))}
      onPressAction={({ nativeEvent }) => {
        combinedActions.find(({ id }) => id === nativeEvent.event)?.run();
      }}
    >
      {props.children ?? (
        <View
          accessible
          accessibilityRole="button"
          accessibilityLabel={gt("Media actions")}
          className="min-h-11 min-w-11 items-center justify-center rounded-md bg-black/60"
        >
          <SymbolView name="ellipsis" size={20} tintColor="#ffffff" type="monochrome" />
        </View>
      )}
    </MediaMenu>
  );
}
