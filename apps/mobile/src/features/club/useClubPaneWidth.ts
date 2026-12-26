import { useWindowDimensions } from "react-native";
import { useWorkspacePaneTargetWidth } from "../layout/workspace-content-width";

// 分栏时窗口里还有列表栏和右栏；按窗口宽度算会让气泡和标题比所在栏更宽。
export function useClubPaneWidth(): number {
  const { width } = useWindowDimensions();
  return useWorkspacePaneTargetWidth() ?? width;
}
