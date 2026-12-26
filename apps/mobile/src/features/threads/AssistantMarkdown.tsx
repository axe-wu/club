import type {
  AssistantCitation,
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { codexArtifactTemplatePresentationLabel } from "@t3tools/shared/codexArtifactTemplatesCopy";
import {
  renderCodexInlineDirectivesAsMarkdown,
  splitCodexArtifactTemplateMarkdown,
} from "@t3tools/shared/codexMarkdownDirectives";
import { textDirection } from "@t3tools/shared/textDirection";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { memo, useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { resolveNativeMarkdownTypography } from "../../lib/appearancePreferences";
import { collectMobileAssistantTextSelectors } from "../../lib/assistantCitationSelection";
import { FONT_FAMILIES } from "../../lib/fontFamilies";
import { splitMarkdownDetails } from "../../lib/markdownDetails";
import { markdownReferenceDefinitions, withReferenceDefinitions } from "../../lib/markdownDocument";
import { flattenThemeColor } from "../../lib/mobileTheme";
import {
  SelectableMarkdownText,
  type MarkdownFileContextMenu,
  type MarkdownImageRenderer,
  type MarkdownImageSourceResolver,
  type MarkdownLinkCustomization,
  type NativeMarkdownTextStyle,
  type SelectableMarkdownSkill,
} from "../../native/SelectableMarkdownText";
import type { SelectableMarkdownTextProps } from "../../native/SelectableMarkdownText.types";
import { withThreadLinkCustomization } from "../../native/useEnrichedLinkVariants";
import { useLiveThreadLinkLabels, useThreadChipPresentations } from "../../state/entities";
import { useModelMentions } from "../../state/model-mentions";
import { useClubMobilePalette } from "../club/clubTheme";
import { ThreadDisclosureChevron } from "./ThreadDisclosureChevron";

/** The reply a link sits in; a file it cites may be where the agent worked before writing it. */
export type MarkdownLinkReply = Pick<
  OrchestrationV2ProjectedTurnItem,
  "sourceThreadId" | "sourceItemId"
>;

export interface MarkdownLinkHandlers {
  readonly onLinkPress: (href: string, reply?: MarkdownLinkReply) => void;
  readonly fileContextMenu: (href: string) => MarkdownFileContextMenu | undefined;
  readonly onFileContextMenuAction: (
    href: string,
    actionId: string,
    reply?: MarkdownLinkReply,
  ) => void;
  /** `withGallery` pages the image through its message's images; the feed's viewer sits outside that scope. */
  readonly onImagePress?: (
    href: string,
    withGallery?: (source: FilePreviewSource) => FilePreviewSource,
  ) => void;
  readonly resolveImageSource?: MarkdownImageSourceResolver;
  readonly fileEmbedLabel?: (href: string, standalone: boolean) => string | null;
  readonly linkCustomization?: (href: string) => MarkdownLinkCustomization | undefined;
}

export interface MarkdownStyleSets {
  readonly user: MarkdownStyleSet;
  readonly assistant: MarkdownStyleSet;
}

export interface MarkdownStyleSet {
  readonly nativeTextStyle: NativeMarkdownTextStyle;
}

const ARTIFACT_TEMPLATE_SYMBOL_BY_KIND: Record<
  CodexArtifactTemplate["artifactKind"],
  AppSymbolName
> = {
  document: "doc.text",
  presentation: "chart.bar.xaxis",
  spreadsheet: "chart.bar.xaxis",
  site: "safari",
  "google-docs": "doc.text",
  "google-slides": "chart.bar.xaxis",
  "google-sheets": "chart.bar.xaxis",
  image: "camera",
  email: "text.bubble",
  slack: "text.bubble",
};

function ArtifactTemplateCard(props: {
  readonly template: CodexArtifactTemplate;
  readonly onUse?: ((template: CodexArtifactTemplate) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const direction = textDirection(props.template.displayName);
  return (
    <View
      className="my-2 min-w-0 flex-row items-center gap-3 rounded-2xl border border-border bg-card px-3 py-3"
      style={direction ? { direction } : undefined}
    >
      <View className="h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-subtle">
        <SymbolView
          name={ARTIFACT_TEMPLATE_SYMBOL_BY_KIND[props.template.artifactKind]}
          size={20}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1">
        <Text className="font-t3-bold text-sm text-foreground" numberOfLines={1}>
          {props.template.displayName}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {codexArtifactTemplatePresentationLabel(props.template.artifactKind, messages)}
        </Text>
      </View>
      {props.onUse ? (
        <Button
          label={gt("Use template")}
          tone="secondary"
          accessibilityLabel={gt("Use {name} template", { name: props.template.displayName })}
          onPress={() => props.onUse?.(props.template)}
        />
      ) : null}
    </View>
  );
}

export const AssistantMarkdownContent = memo(function AssistantMarkdownContent(props: {
  readonly markdown: string;
  readonly messageActions?: SelectableMarkdownTextProps["messageActions"];
  readonly environmentId: EnvironmentId;
  readonly citationSource?: Pick<AssistantCitation, "threadId" | "messageId">;
  readonly onCiteAssistantText?: (citation: AssistantCitation) => void;
  readonly markdownStyles: MarkdownStyleSet;
  readonly linkHandlers: MarkdownLinkHandlers;
  readonly reply?: MarkdownLinkReply | undefined;
  readonly onUseArtifactTemplate?: ((template: CodexArtifactTemplate) => void) | undefined;
  readonly renderImage: MarkdownImageRenderer;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill> | undefined;
}) {
  const gt = useGT();
  const liveMarkdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const [quoteSelection, setQuoteSelection] = useState<{
    markdown: string;
    selectors: ReturnType<typeof collectMobileAssistantTextSelectors>;
  } | null>(null);
  if (quoteSelection !== null && quoteSelection.markdown !== liveMarkdown) setQuoteSelection(null);
  const quoteChoices = quoteSelection?.selectors ?? [];
  const cite = ({ selector }: (typeof quoteChoices)[number]) => {
    if (!props.citationSource || !props.onCiteAssistantText) return;
    setQuoteSelection(null);
    props.onCiteAssistantText({
      version: 1,
      environmentId: props.environmentId,
      ...props.citationSource,
      ...selector,
    });
  };
  const models = useModelMentions(props.environmentId, props.markdown);
  const threadPresentations = useThreadChipPresentations(props.environmentId, liveMarkdown);
  const withGallery = useFilePreviewGallery();
  const onImagePress = props.linkHandlers.onImagePress;
  const linkHandlers: MarkdownLinkHandlers = {
    ...props.linkHandlers,
    ...(onImagePress ? { onImagePress: (href: string) => onImagePress(href, withGallery) } : {}),
    onLinkPress: (href) => props.linkHandlers.onLinkPress(href, props.reply),
    onFileContextMenuAction: (href, actionId) =>
      props.linkHandlers.onFileContextMenuAction(href, actionId, props.reply),
    linkCustomization: (href) => {
      const presentation = threadPresentations.get(href);
      return withThreadLinkCustomization(props.linkHandlers.linkCustomization?.(href), {
        iconUri: presentation?.iconUri,
        isTask: presentation?.isTask,
        wrapsInline: parseThreadLinkHref(href) !== null,
      });
    },
  };

  return (
    <>
      <AssistantMarkdownBlocks
        markdown={liveMarkdown}
        messageActions={props.messageActions}
        onCiteText={
          props.onCiteAssistantText && props.citationSource
            ? (text, path) => {
                if (!text.trim()) return;
                if (text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
                  Dialog.alert(
                    gt("Quote is too long"),
                    gt("Select up to {max} characters to cite.", {
                      max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString(),
                    }),
                  );
                  return;
                }
                const selectors = collectMobileAssistantTextSelectors(liveMarkdown, path, text);
                if (selectors.length === 0) {
                  Dialog.alert(
                    gt("Unable to locate quote"),
                    gt("Select more surrounding text to cite its source accurately."),
                  );
                  return;
                }
                if (selectors.length === 1) cite(selectors[0]!);
                else setQuoteSelection({ markdown: liveMarkdown, selectors });
              }
            : undefined
        }
        markdownStyles={props.markdownStyles}
        linkHandlers={linkHandlers}
        onUseArtifactTemplate={props.onUseArtifactTemplate}
        renderImage={props.renderImage}
        skills={props.skills}
        models={models}
      />
      {quoteChoices.length > 0 && props.onCiteAssistantText ? (
        <Sheet title={gt("Choose quote source")} onClose={() => setQuoteSelection(null)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ padding: 20 }}
          >
            <ListSection
              title={gt("This text appears more than once. Choose the passage you selected.")}
            >
              {quoteChoices.map((choice) => (
                <ListActionRow
                  key={choice.selector.start}
                  label={gt("Occurrence {index} of {count}", {
                    index: choice.index + 1,
                    count: choice.count,
                  })}
                  description={`${choice.selector.prefix}${choice.selector.text}${choice.selector.suffix}`}
                  onPress={() => cite(choice)}
                />
              ))}
            </ListSection>
          </ScrollView>
        </Sheet>
      ) : null}
    </>
  );
});

// Folds split first, so an artifact card inside a fold stays inside it.
function AssistantMarkdownBlocks(props: {
  readonly markdown: string;
  readonly messageActions?: SelectableMarkdownTextProps["messageActions"];
  readonly citationPath?: string;
  readonly onCiteText?: (text: string, path: string) => void;
  /** The reply's reference definitions, passed down by the enclosing fold. */
  readonly definitions?: ReadonlyArray<string> | undefined;
  readonly markdownStyles: MarkdownStyleSet;
  readonly linkHandlers: MarkdownLinkHandlers;
  readonly onUseArtifactTemplate?: ((template: CodexArtifactTemplate) => void) | undefined;
  readonly renderImage: MarkdownImageRenderer;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill> | undefined;
  readonly models: ReturnType<typeof useModelMentions>;
}) {
  const m = useMessages();
  const { blocks, definitions } = useMemo(() => {
    const blocks = splitMarkdownDetails(props.markdown, m).map((block) =>
      block.kind === "details"
        ? block
        : { ...block, segments: splitCodexArtifactTemplateMarkdown(block.markdown) },
    );
    const [first] = blocks;
    // A reply rendered as one document resolves its own references; skip the extra parse.
    const whole = blocks.length === 1 && first?.kind === "markdown" && first.segments.length === 1;
    return {
      blocks,
      definitions: props.definitions ?? (whole ? [] : markdownReferenceDefinitions(props.markdown)),
    };
  }, [m, props.markdown, props.definitions]);
  return blocks.map((block, blockIndex) => {
    if (block.kind === "details") {
      return (
        <MarkdownDetailsFold
          key={`details:${block.sourceOffset}`}
          summary={block.summary}
          initiallyOpen={block.open}
        >
          <AssistantMarkdownBlocks
            {...props}
            markdown={block.body}
            definitions={definitions}
            citationPath={`${props.citationPath ?? ""}${blockIndex}/`}
          />
        </MarkdownDetailsFold>
      );
    }
    return block.segments.map((segment, segmentIndex) => {
      const offset = block.sourceOffset + segment.sourceOffset;
      if (segment.kind === "artifact-template") {
        return (
          <ArtifactTemplateCard
            key={`artifact-template:${offset}`}
            template={segment.template}
            onUse={props.onUseArtifactTemplate}
          />
        );
      }
      if (segment.markdown.trim().length === 0) return null;
      return (
        <SelectableMarkdownText
          key={`markdown:${offset}`}
          markdown={renderCodexInlineDirectivesAsMarkdown(
            withReferenceDefinitions(segment.markdown, definitions),
          )}
          skills={props.skills}
          models={props.models}
          textStyle={props.markdownStyles.nativeTextStyle}
          messageActions={props.messageActions}
          onCiteText={
            props.onCiteText
              ? (text) =>
                  props.onCiteText?.(
                    text,
                    `${props.citationPath ?? ""}${blockIndex}:${segmentIndex}`,
                  )
              : undefined
          }
          {...props.linkHandlers}
          renderImage={props.renderImage}
        />
      );
    });
  });
}

function MarkdownDetailsFold(props: {
  readonly summary: string;
  readonly initiallyOpen: boolean;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(props.initiallyOpen);
  return (
    <View className="my-2 border-y border-border">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.summary}
        accessibilityState={{ expanded }}
        hitSlop={4}
        className="min-h-10 flex-row items-center gap-2 py-2"
        onPress={() => {
          void Haptics.selectionAsync();
          setExpanded((value) => !value);
        }}
      >
        <ThreadDisclosureChevron
          expanded={expanded}
          collapsedDirection="right"
          size={12}
          tintColorClassName="accent-icon-subtle"
        />
        <Text className="min-w-0 shrink font-t3-medium text-sm text-foreground">
          {props.summary}
        </Text>
      </Pressable>
      {expanded ? <View className="pb-3 pl-5">{props.children}</View> : null}
    </View>
  );
}

// 对话正文内所有 Markdown 标题严格控制在 17px Agent 名称之下，避免正文标题反压发言人层级。
export const CLUB_MARKDOWN_HEADING_FONT_SIZES = [16.5, 16, 15.5, 15, 15, 15] as const;
export const CLUB_MARKDOWN_FONT_SIZE = 15;
export const CLUB_MARKDOWN_LINE_HEIGHT = 23;

/** Club 群聊气泡内的 Agent Markdown 全部取 Club 调色板，不依赖私聊主题变量。 */
function useClubAssistantMarkdownStyle(): MarkdownStyleSet {
  const palette = useClubMobilePalette();
  const typography = resolveNativeMarkdownTypography(CLUB_MARKDOWN_FONT_SIZE);
  return {
    nativeTextStyle: {
      color: palette.body,
      strongColor: palette.ink,
      mutedColor: palette.body,
      linkColor: palette.statusRunning,
      inlineCodeColor: palette.ink,
      codeColor: palette.ink,
      codeBackgroundColor: palette.surfaceRaised,
      codeBlockBackgroundColor: palette.surfaceRaised,
      fileTextColor: palette.ink,
      quoteMarkerColor: palette.muted,
      dividerColor: palette.hair,
      // Native chip drawing parses opaque hex only.
      contextChipBorderColor: flattenThemeColor(palette.hair, palette.surface),
      fontSize: typography.fontSize,
      lineHeight: CLUB_MARKDOWN_LINE_HEIGHT,
      headingFontSizes: CLUB_MARKDOWN_HEADING_FONT_SIZES,
      fontFamily: FONT_FAMILIES.regular,
      headingFontFamily: FONT_FAMILIES.bold,
      boldFontFamily: FONT_FAMILIES.bold,
    },
  };
}

const NO_MARKDOWN_FILE_MENU = () => undefined;
const NO_MARKDOWN_FILE_ACTION = () => undefined;
const NO_MARKDOWN_IMAGE: MarkdownImageRenderer = () => null;

/**
 * 不挂在任何 environment 上的 Club 消息（群聊等 Hub 消息）沿用私聊同一套 Markdown 渲染与排版，
 * 只是没有线程链接标签、模型提及与文件菜单这类依赖 environment 的增强。
 */
export const ClubStandaloneMarkdownContent = memo(function ClubStandaloneMarkdownContent(props: {
  readonly markdown: string;
  readonly onLinkPress: (href: string) => void;
  /** 人发的消息：与私聊用户消息一样整段渲染并保留软换行。 */
  readonly userMessage?: boolean;
  readonly linkCustomization?: (href: string) => MarkdownLinkCustomization | undefined;
}) {
  const markdownStyle = useClubAssistantMarkdownStyle();
  const models = useModelMentions(undefined, props.markdown);
  const linkHandlers: MarkdownLinkHandlers = {
    onLinkPress: (href) => props.onLinkPress(href),
    fileContextMenu: NO_MARKDOWN_FILE_MENU,
    onFileContextMenuAction: NO_MARKDOWN_FILE_ACTION,
    ...(props.linkCustomization ? { linkCustomization: props.linkCustomization } : {}),
  };
  if (props.userMessage) {
    return (
      <SelectableMarkdownText
        markdown={props.markdown}
        models={models}
        textStyle={markdownStyle.nativeTextStyle}
        preserveSoftBreaks
        {...linkHandlers}
        renderImage={NO_MARKDOWN_IMAGE}
      />
    );
  }
  return (
    <AssistantMarkdownBlocks
      markdown={props.markdown}
      markdownStyles={markdownStyle}
      linkHandlers={linkHandlers}
      renderImage={NO_MARKDOWN_IMAGE}
      models={models}
    />
  );
});
