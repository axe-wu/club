import {
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
} from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { MiddleTruncateText } from "../../components/ui/MiddleTruncateText";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Sheet } from "../../components/ui/Sheet";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { clubMobileRadius, useClubMobilePalette } from "./clubTheme";

function normalizeWorkspacePath(raw: string): string {
  return raw.trim().replace(/[\\/]+$/, "");
}

function isWorktreeOrNestedSubdir(workspaceRoot: string, allRoots: ReadonlyArray<string>): boolean {
  const normalized = normalizeWorkspacePath(workspaceRoot);
  if (!normalized) return true;
  if (
    normalized.includes("/.club-worktrees/") ||
    normalized.includes("/.t3/worktrees/") ||
    normalized.includes("/.codex/worktrees/") ||
    normalized.includes("/.worktrees/")
  ) {
    return true;
  }
  return allRoots.some(
    (other) =>
      other !== normalized &&
      (normalized.startsWith(`${other}/`) || normalized.startsWith(`${other}\\`)),
  );
}

/**
 * 优先推荐顶层项目目录，过滤或后置 worktree 与嵌套子目录（如 apps/server）。
 */
export function rankClubProjectDirectories<
  T extends { readonly id: string; readonly title: string; readonly workspaceRoot: string },
>(
  projects: ReadonlyArray<T>,
  options?: {
    readonly preferredIds?: ReadonlySet<string>;
    readonly excludeNested?: boolean;
  },
): ReadonlyArray<T> {
  const seenRoots = new Set<string>();
  const unique: T[] = [];
  for (const project of projects) {
    const key = normalizeWorkspacePath(project.workspaceRoot);
    if (!key || seenRoots.has(key)) continue;
    seenRoots.add(key);
    unique.push(project);
  }
  const allRoots = unique.map((project) => normalizeWorkspacePath(project.workspaceRoot));
  const rootsOnly = unique.filter(
    (project) => !isWorktreeOrNestedSubdir(project.workspaceRoot, allRoots),
  );
  const candidates = options?.excludeNested && rootsOnly.length > 0 ? rootsOnly : unique;

  return [...candidates].sort((left, right) => {
    const leftNested = isWorktreeOrNestedSubdir(left.workspaceRoot, allRoots) ? 1 : 0;
    const rightNested = isWorktreeOrNestedSubdir(right.workspaceRoot, allRoots) ? 1 : 0;
    if (leftNested !== rightNested) return leftNested - rightNested;
    const leftPreferred = options?.preferredIds?.has(left.id) ? 0 : 1;
    const rightPreferred = options?.preferredIds?.has(right.id) ? 0 : 1;
    if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
    return left.title.localeCompare(right.title, "zh-CN");
  });
}

export function ClubProjectDirectoryModal(props: {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId;
  readonly initialPath: string;
  readonly onSelect: (path: string) => void;
  readonly onClose: () => void;
}) {
  if (!props.visible) return null;
  return (
    <ClubProjectDirectoryModalBody
      environmentId={props.environmentId}
      initialPath={props.initialPath}
      onSelect={props.onSelect}
      onClose={props.onClose}
    />
  );
}

function ClubProjectDirectoryModalBody(props: {
  readonly environmentId: EnvironmentId;
  readonly initialPath: string;
  readonly onSelect: (path: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const [browsePath, setBrowsePath] = useState(() =>
    ensureBrowseDirectoryPath(props.initialPath.trim() || "~"),
  );

  const browse = useEnvironmentQuery(
    filesystemEnvironment.browse({
      environmentId: props.environmentId,
      input: { partialPath: browsePath },
    }),
  );

  const currentPath = browse.data?.parentPath ?? browsePath;
  const parentPath = browse.data ? getBrowseParentPath(browse.data.parentPath) : null;

  return (
    <Sheet
      title={gt("Choose working directory")}
      headerMode="inline"
      initialDetent={0.78}
      onClose={props.onClose}
    >
      <View style={[styles.pathBar, { borderBottomColor: palette.hair }]}>
        <MiddleTruncateText
          value={currentPath}
          kind="path"
          fallbackMaxChars={40}
          approxCharWidth={7.5}
          style={[styles.pathText, { color: palette.body }]}
        />
        {parentPath ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void Haptics.selectionAsync();
              setBrowsePath(ensureBrowseDirectoryPath(parentPath));
            }}
            style={[styles.upButton, { borderColor: palette.hair }]}
          >
            <SymbolView name="arrow.turn.left.up" size={13} tintColor={palette.ink} />
            <Text style={[styles.upLabel, { color: palette.ink }]}>
              <T>Up one level</T>
            </Text>
          </Pressable>
        ) : null}
      </View>

      <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
        {browse.isPending && !browse.data ? (
          <View style={styles.stateBox}>
            <ActivityIndicator color={palette.muted} />
            <Text style={[styles.stateText, { color: palette.muted }]}>
              <T>Reading directory…</T>
            </Text>
          </View>
        ) : browse.error ? (
          <View style={styles.stateBox}>
            <Text style={[styles.stateText, { color: palette.statusFailed }]}>{browse.error}</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setBrowsePath(ensureBrowseDirectoryPath("~"))}
              style={[styles.upButton, { borderColor: palette.hair }]}
            >
              <Text style={[styles.upLabel, { color: palette.ink }]}>
                <T>Back to home directory</T>
              </Text>
            </Pressable>
          </View>
        ) : (browse.data?.entries.length ?? 0) === 0 ? (
          <View style={styles.stateBox}>
            <Text style={[styles.stateText, { color: palette.muted }]}>
              <T>This directory has no subfolders</T>
            </Text>
          </View>
        ) : (
          browse.data?.entries.map((entry) => (
            <Pressable
              key={entry.fullPath}
              accessibilityRole="button"
              onPress={() => {
                void Haptics.selectionAsync();
                setBrowsePath(ensureBrowseDirectoryPath(entry.fullPath));
              }}
              style={({ pressed }) => [
                styles.entryRow,
                {
                  backgroundColor: pressed ? palette.surfaceRaised : palette.surface,
                  borderColor: palette.hair,
                },
              ]}
            >
              <SymbolView name="folder" size={16} tintColor={palette.muted} />
              <MiddleTruncateText
                value={entry.name}
                kind="path"
                style={[styles.entryName, { color: palette.ink }]}
              />
              <SymbolView name="chevron.right" size={13} tintColor={palette.muted} />
            </Pressable>
          ))
        )}
      </ScrollView>

      <View
        style={[
          styles.footer,
          { borderTopColor: palette.hair, paddingBottom: Math.max(insets.bottom, 16) },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          onPress={props.onClose}
          style={[styles.secondaryButton, { borderColor: palette.hair }]}
        >
          <Text style={[styles.secondaryLabel, { color: palette.ink }]}>
            <T>Cancel</T>
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={!browse.data}
          onPress={() => {
            if (!browse.data) return;
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            props.onSelect(browse.data.parentPath);
            props.onClose();
          }}
          style={[
            styles.primaryButton,
            {
              backgroundColor: palette.ink,
              opacity: browse.data ? 1 : 0.45,
            },
          ]}
        >
          <Text style={[styles.primaryLabel, { color: palette.canvas }]}>
            <T>Choose this directory</T>
          </Text>
        </Pressable>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  pathBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pathText: {
    flex: 1,
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 17,
  },
  upButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: clubMobileRadius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  upLabel: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.caption,
    fontWeight: "600",
  },
  list: {
    flex: 1,
  },
  listContent: {
    padding: 16,
    gap: 8,
  },
  stateBox: {
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    paddingVertical: 28,
    paddingHorizontal: 16,
  },
  stateText: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.label,
    textAlign: "center",
  },
  entryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 46,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: clubMobileRadius.control,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  entryName: {
    flex: 1,
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.body,
    fontWeight: "500",
  },
  footer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  secondaryButton: {
    minHeight: 40,
    paddingHorizontal: 16,
    borderRadius: clubMobileRadius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryLabel: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "600",
  },
  primaryButton: {
    minHeight: 40,
    paddingHorizontal: 18,
    borderRadius: clubMobileRadius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryLabel: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.footnote,
    fontWeight: "600",
  },
});
