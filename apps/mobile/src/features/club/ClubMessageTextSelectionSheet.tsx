import { useGT } from "gt-react-native";
import { Platform, ScrollView, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { ClubText as Text, ClubTextInput } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { useClubMobilePalette } from "./clubTheme";

/**
 * 「选择文本」：长按菜单占用了气泡上的长按手势，这里给出可局部选择的纯文本。
 * iOS 的 Text selectable 只能整段复制，所以用只读 TextInput；Android TextView 原生支持局部选择。
 */
export function ClubMessageTextSelectionSheet(props: {
  readonly text: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  if (props.text === null) return null;

  const text = props.text;
  const textStyle = [styles.text, { color: palette.ink }];
  const bottomInset = Math.max(insets.bottom, 16);

  return (
    <Sheet
      title={gt("Select text")}
      headerMode="inline"
      initialDetent={0.75}
      headerTrailing={
        <Button label={gt("Copy all")} tone="text" onPress={() => copyTextWithHaptic(text)} />
      }
      onClose={props.onClose}
    >
      {Platform.OS === "ios" ? (
        <ClubTextInput
          value={text}
          editable={false}
          multiline
          scrollEnabled
          style={[textStyle, styles.body, { paddingBottom: bottomInset }]}
        />
      ) : (
        <ScrollView style={styles.body} contentContainerStyle={{ paddingBottom: bottomInset }}>
          <Text selectable style={textStyle}>
            {text}
          </Text>
        </ScrollView>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  body: { flex: 1, paddingHorizontal: 18, paddingTop: 4, minHeight: 120 },
  text: { fontSize: CLUB_FONT_SIZE.body, lineHeight: 24 },
});
