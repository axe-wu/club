import type { MenuAction } from "@react-native-menu/menu";
import { msg, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import type { ComposerMediaSource } from "../../lib/composerImages";
import { useClubMobilePalette } from "../club/clubTheme";
import { useComposerCamera } from "./ComposerCamera";

const MEDIA_MENU_ACTIONS: MenuAction[] = [
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "photos", title: msg("Photo Library"), image: "photo" },
];
const FILES_MENU_ACTION: MenuAction = { id: "files", title: msg("Choose Files"), image: "folder" };

export function ComposerAttachmentButton(props: {
  readonly clubDirectMessage?: boolean;
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly children?: ReactNode;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
  readonly onAttachSecret?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scale } = useAndroidControlSizing();
  const clubPalette = useClubMobilePalette();
  const { camera, takePhoto } = useComposerCamera();
  const label = props.children ? gt("Add image") : gt("Add attachment");
  const button = props.children ?? (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
    >
      <SymbolView
        name="plus"
        size={props.clubDirectMessage ? 17 : Math.round((props.size === "large" ? 26 : 20) * scale)}
        weight="regular"
        tintColorClassName="accent-icon"
        tintColor={props.clubDirectMessage ? clubPalette.ink : undefined}
        type="monochrome"
      />
    </Pressable>
  );

  const actions: MenuAction[] = props.clubDirectMessage
    ? [
        { id: "camera", title: gt("Take Photo"), image: "camera" },
        { id: "photos", title: gt("Photos"), image: "photo" },
        ...(props.supportsFiles && props.onPickFiles
          ? [{ id: "files", title: gt("Files"), image: "folder" }]
          : []),
      ]
    : (props.supportsFiles && props.onPickFiles
        ? [...MEDIA_MENU_ACTIONS, FILES_MENU_ACTION]
        : MEDIA_MENU_ACTIONS
      ).map((action) => ({ ...action, title: m(action.title) }));

  if (props.onAttachSecret) {
    actions.push({ id: "secret", title: gt("Attach secret"), image: "lock" });
  }

  return (
    <>
      {camera}
      {props.disabled ? (
        button
      ) : (
        <Menu
          accessible
          accessibilityLabel={label}
          accessibilityRole="button"
          actions={actions}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "camera") {
              void props.onPickMedia({ takePhoto });
            } else if (nativeEvent.event === "photos") {
              void props.onPickMedia("library");
            } else if (nativeEvent.event === "files") {
              void props.onPickFiles?.();
            } else if (nativeEvent.event === "secret") {
              props.onAttachSecret?.();
            }
          }}
        >
          {button}
        </Menu>
      )}
    </>
  );
}
