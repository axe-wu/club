import { modelChipIcon } from "../lib/contextChipIconSource";
import { useMemo } from "react";
import {
  assistantCitationLabel,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import { Image, useWindowDimensions } from "react-native";
import type { LinkPillContent, MarkdownStyle } from "react-native-enriched-markdown";
import type { ComposerContextRecord } from "@t3tools/contracts";
import { contextChipAccent, contextChipPresentation } from "../lib/composerChipPresentation";
import { CONTEXT_CHIP_ICON_SOURCES } from "../lib/contextChipIcons.generated";
import { FONT_FAMILIES } from "../lib/fontFamilies";
import { contextChipIconSource } from "../lib/contextChipIconSource";
import { markdownFileIconSource } from "../lib/markdownFileIcons";
import { markdownLinkIcon } from "../lib/markdownLinkIcons";
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { resolveMarkdownFileIcon, resolveMarkdownLinkPresentation } from "../lib/markdownLinks";
import type {
  MarkdownLinkCustomization,
  SelectableMarkdownTextProps,
} from "./SelectableMarkdownText.types";
import {
  enrichedContextLinkPresentation,
  enrichedLinkVariantPattern,
  enrichedModelReference,
  enrichedSkillReference,
  enrichedThreadLinkPresentation,
} from "../lib/enrichedLinkPresentation";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { truncateMiddleText } from "@t3tools/shared/middleTruncate";

function chipCustomization(
  chip: ReturnType<typeof enrichedContextLinkPresentation>,
  options?: { readonly wrapsInline?: boolean },
): MarkdownLinkCustomization | undefined {
  if (!chip) return undefined;
  return {
    label: chip.label,
    icon: contextChipIconSource(chip.icon),
    chip: { accent: chip.accent, tintsIcon: chip.icon.kind === "chip" },
    ...(options?.wrapsInline ? { wrapsInline: true } : {}),
  };
}

export function enrichedContextLinkCustomization(
  href: string,
  records?: ReadonlyArray<ComposerContextRecord>,
) {
  return chipCustomization(enrichedContextLinkPresentation(href, records));
}

export function enrichedThreadLinkCustomization(
  href: string,
  options?: { readonly isTask?: boolean; readonly wrapsInline?: boolean },
) {
  return chipCustomization(enrichedThreadLinkPresentation(href, { isTask: options?.isTask }), {
    wrapsInline: options?.wrapsInline ?? true,
  });
}

export function withChipIcon(
  customization: MarkdownLinkCustomization | undefined,
  iconUri: string | undefined,
): MarkdownLinkCustomization | undefined {
  return iconUri && customization?.chip
    ? {
        ...customization,
        icon: { uri: iconUri },
        chip: { ...customization.chip, tintsIcon: false },
      }
    : customization;
}

export function withThreadLinkCustomization(
  customization: MarkdownLinkCustomization | undefined,
  options: { readonly iconUri?: string; readonly isTask?: boolean; readonly wrapsInline?: boolean },
): MarkdownLinkCustomization | undefined {
  if (!customization) return undefined;
  const base = options.isTask
    ? {
        ...customization,
        icon: CONTEXT_CHIP_ICON_SOURCES["list-checks"],
        ...(customization.chip ? { chip: { ...customization.chip, tintsIcon: true } } : {}),
      }
    : withChipIcon(customization, options.iconUri);
  if (!base) return undefined;
  return options.wrapsInline ? { ...base, wrapsInline: true } : base;
}

function presentation(
  url: string,
  props: Pick<SelectableMarkdownTextProps, "linkCustomization" | "skills" | "models" | "textStyle">,
  inlineMaxChars: number,
): MarkdownLinkCustomization | undefined {
  const custom = props.linkCustomization?.(url);
  if (custom) return custom;
  const citation = parseAssistantCitationHref(url);
  if (citation)
    return {
      label: assistantCitationLabel(citation),
      icon: CONTEXT_CHIP_ICON_SOURCES["message-circle"],
      chip: { accent: contextChipPresentation("citation").accent, tintsIcon: true },
    };
  const context = enrichedContextLinkCustomization(url);
  if (context) return context;
  const skill = enrichedSkillReference(url, props.skills);
  if (skill)
    return {
      label: formatProviderSkillDisplayName(skill),
      icon: CONTEXT_CHIP_ICON_SOURCES.skill,
      chip: { accent: contextChipPresentation("skill").accent, tintsIcon: true },
    };
  const model = enrichedModelReference(url, props.models);
  if (model) {
    const icon = modelChipIcon(model);
    return {
      label: model.label,
      icon: icon.source,
      chip: {
        accent: icon.accent,
        tintsIcon: icon.tintsIcon,
      },
    };
  }
  const link = resolveMarkdownLinkPresentation(url);
  if (link.kind === "file")
    return {
      label: truncateMiddleText(link.label, inlineMaxChars, {
        kind: link.label.includes("/") || link.label.includes("\\") ? "path" : "filename",
      }),
      icon: markdownFileIconSource(link.icon),
      chip: { accent: contextChipPresentation("mention").accent, tintsIcon: false },
    };
  const icon = link.kind === "external" ? markdownLinkIcon(link.host) : null;
  if (icon) {
    return {
      color: props.textStyle.linkColor,
      icon: icon.source,
      ...(icon.tints ? { iconTintColor: props.textStyle.linkColor } : {}),
    };
  }
  return undefined;
}

export function useEnrichedLinkVariants(
  urls: ReadonlyArray<string>,
  props: SelectableMarkdownTextProps,
  fileHrefs: ReadonlySet<string>,
) {
  const { linkCustomization, skills, models, textStyle, fileEmbedLabel } = props;
  const theme = useUniwindTheme();
  const { width, fontScale } = useWindowDimensions();
  const safeFontScale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const inlineMaxChars = Math.max(
    14,
    Math.min(44, Math.floor((Math.max(240, width) - 64) / (9.5 * safeFontScale))),
  );
  const links = useMemo(() => {
    const byUrl = new Map<string, MarkdownLinkCustomization>();
    for (const url of urls) {
      if (byUrl.has(url)) continue;
      const label = fileHrefs.has(url) ? fileEmbedLabel?.(url, false) : null;
      const value = label
        ? {
            label: truncateMiddleText(label, inlineMaxChars, { kind: "filename" }),
            color: textStyle.fileTextColor,
            icon: markdownFileIconSource(resolveMarkdownFileIcon(label)),
          }
        : presentation(url, { linkCustomization, skills, models, textStyle }, inlineMaxChars);
      if (value) byUrl.set(url, value);
    }
    return byUrl;
  }, [
    urls,
    linkCustomization,
    skills,
    models,
    textStyle,
    fileHrefs,
    fileEmbedLabel,
    inlineMaxChars,
  ]);
  const chipForegrounds = useMemo(
    () =>
      new Map(
        [...links].map(([url, link]) => [
          url,
          link.chip
            ? (contextChipAccent(link.chip.accent, theme, textStyle.color) ?? textStyle.color)
            : undefined,
        ]),
      ),
    [links, textStyle, theme],
  );
  const linkVariants = useMemo<MarkdownStyle["linkVariants"]>(
    () =>
      Object.fromEntries(
        [...links].map(([url, link]) => {
          const chipForeground = chipForegrounds.get(url);
          return [
            enrichedLinkVariantPattern(url),
            {
              ...(link.wrapsInline
                ? {}
                : {
                    pill: {
                      borderColor: "transparent",
                      borderWidth: 0,
                      borderRadius: 0,
                      paddingHorizontal: 2,
                      paddingVertical: 0,
                    },
                  }),
              fontFamily: chipForeground ? FONT_FAMILIES.medium : textStyle.fontFamily,
              color: chipForeground ?? link.color ?? textStyle.fileTextColor,
              underline: false,
              backgroundColor: "transparent",
            },
          ];
        }),
      ),
    [chipForegrounds, links, textStyle],
  );
  const linkPillContent = useMemo<Record<string, LinkPillContent>>(
    () =>
      Object.fromEntries(
        [...links].flatMap(([url, link]) =>
          link.wrapsInline
            ? []
            : [
                [
                  url,
                  {
                    label: link.label,
                    iconUri: link.icon ? Image.resolveAssetSource(link.icon)?.uri : undefined,
                    iconTintColor: link.chip?.tintsIcon
                      ? chipForegrounds.get(url)
                      : link.iconTintColor,
                  },
                ] as const,
              ],
        ),
      ),
    [chipForegrounds, links],
  );
  return { linkVariants, linkPillContent };
}
