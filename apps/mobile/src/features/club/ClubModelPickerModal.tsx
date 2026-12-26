import {
  getPromptControlledTraits,
  getTraitSelectChange,
  isReasoningControl,
  replaceDescriptorCurrentValue,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentValue,
} from "@t3tools/shared/model";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { ScrollView, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { SliderRow } from "../../components/ui/SliderRow";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import type { MessageResolver } from "../../i18n/messages";
import { buildModelOptions, groupByProvider, type ModelOption } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import { selectThreadModel } from "../../state/thread-model-selection";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import { ModelRow } from "../threads/ThreadSettingsRows";

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type BooleanDescriptor = Extract<ProviderOptionDescriptor, { type: "boolean" }>;

interface ClubModelPickerModalProps {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly serverConfig: ServerConfig | null;
  readonly modelSelection: ModelSelection;
  readonly reportedModelSelection?: ModelSelection | null | undefined;
  readonly canSwitchProvider: boolean;
  readonly lockedProviderInstanceId?: ModelSelection["instanceId"] | undefined;
  readonly prompt: string;
  readonly onChangePrompt: (text: string) => void;
  readonly onSelectModelSelection?: (selection: ModelSelection) => void;
  readonly onClose: () => void;
}

/**
 * 与桌面端 apps/web/src/components/chat/ComposerModelEffort.tsx 的 splitSpeed 保持一致：
 * serviceTier、Claude fastMode 与 ultracode 单独展示在速度模式栏，其余按推理档位 + 附加选项展示。
 */
function splitSpeedDescriptors(
  selects: ReadonlyArray<SelectDescriptor>,
  toggles: ReadonlyArray<BooleanDescriptor>,
) {
  const speedSelect = selects.find((descriptor) => descriptor.id === "serviceTier") ?? null;
  const fastToggle = toggles.find((descriptor) => descriptor.id === "fastMode") ?? null;
  const ultracodeToggle = toggles.find((descriptor) => descriptor.id === "ultracode") ?? null;
  const columnSelects = selects.filter((descriptor) => descriptor !== speedSelect);
  const columnToggles = toggles.filter(
    (descriptor) => descriptor !== fastToggle && descriptor !== ultracodeToggle,
  );
  const effortSelect = columnSelects.find((descriptor) => isReasoningControl(descriptor)) ?? null;
  const effortToggle =
    effortSelect === null
      ? (columnToggles.find((descriptor) => isReasoningControl(descriptor)) ?? null)
      : null;
  return {
    speedSelect,
    fastToggle,
    ultracodeToggle,
    effortSelect,
    effortToggle,
  };
}

function formatSpeedLabel(id: string, rawLabel: string, resolve: MessageResolver): string {
  const normalized = rawLabel.trim().toLowerCase();
  if (
    id === "default" ||
    normalized === "standard" ||
    normalized === "normal" ||
    normalized === "default"
  ) {
    return resolve(msg("Normal"));
  }
  if (id === "ultrafast" || normalized === "ultrafast" || normalized === "ultra fast") {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Club shows speed-mode names in English in every language.
    return "Ultrafast";
  }
  if (id === "priority" || normalized === "fast") {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Club shows speed-mode names in English in every language.
    return "Fast";
  }
  return rawLabel;
}

export function ClubModelPickerModal(props: ClubModelPickerModalProps) {
  if (!props.visible) return null;
  return <ClubModelPickerModalBody {...props} />;
}

function ClubModelPickerModalBody(props: ClubModelPickerModalProps) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();

  const effectiveLockedProviderInstanceId =
    props.lockedProviderInstanceId ??
    (props.canSwitchProvider ? undefined : props.modelSelection.instanceId);

  const modelOptions = buildModelOptions(
    props.serverConfig,
    props.modelSelection,
    effectiveLockedProviderInstanceId,
    props.projectId,
    false,
    props.canSwitchProvider && props.lockedProviderInstanceId !== undefined,
  );
  const groups = groupByProvider(modelOptions);
  const currentOption =
    modelOptions.find(
      (option) =>
        option.selection.instanceId === props.modelSelection.instanceId &&
        option.selection.model === props.modelSelection.model,
    ) ?? null;

  const descriptors = resolveProviderOptionDescriptors({
    capabilities: currentOption?.capabilities,
    selections: props.modelSelection.options,
  });
  const selectDescriptors = descriptors.filter(
    (descriptor): descriptor is SelectDescriptor => descriptor.type === "select",
  );
  const booleanDescriptors = descriptors.filter(
    (descriptor): descriptor is BooleanDescriptor => descriptor.type === "boolean",
  );
  const { speedSelect, fastToggle, ultracodeToggle, effortSelect, effortToggle } =
    splitSpeedDescriptors(selectDescriptors, booleanDescriptors);

  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const effortDescriptor = effortSelect ?? promptTraits.primarySelectDescriptor;

  const persistOptions = (nextOptions: ReadonlyArray<ProviderOptionSelection>) => {
    rememberModelOptions(props.modelSelection.instanceId, props.modelSelection.model, nextOptions);
    const nextSelection: ModelSelection = { ...props.modelSelection, options: nextOptions };
    if (props.onSelectModelSelection) {
      props.onSelectModelSelection(nextSelection);
      return;
    }
    selectThreadModel(
      { environmentId: props.environmentId, threadId: props.threadId },
      nextSelection,
    );
  };

  const handleSelectModel = (option: ModelOption) => {
    if (option.isUnavailable) return;
    void Haptics.selectionAsync();
    const nextSelection = withRememberedModelOptions(option.selection);
    if (props.onSelectModelSelection) {
      props.onSelectModelSelection(nextSelection);
    } else {
      selectThreadModel(
        { environmentId: props.environmentId, threadId: props.threadId },
        nextSelection,
      );
    }
    props.onClose();
  };

  const handleSelectDescriptorOption = (
    descriptor: SelectDescriptor,
    value: string,
    options?: { readonly skipHaptic?: boolean },
  ) => {
    if (descriptor.id === promptTraits.primarySelectDescriptor?.id) {
      const change = getTraitSelectChange(
        { ...promptTraits, descriptors },
        descriptor,
        props.prompt,
        value,
      );
      if (!change) return;
      if (!options?.skipHaptic) void Haptics.selectionAsync();
      if (change.prompt !== props.prompt) {
        props.onChangePrompt(change.prompt);
      }
      persistOptions(change.modelOptions ?? []);
      return;
    }
    const nextDescriptors = replaceDescriptorCurrentValue(descriptors, descriptor.id, value);
    const nextOptions = buildProviderOptionSelectionsFromDescriptors(nextDescriptors) ?? [];
    if (!options?.skipHaptic) void Haptics.selectionAsync();
    persistOptions(nextOptions);
  };

  const handleToggleBooleanOption = (descriptorId: string, nextValue: boolean) => {
    const nextDescriptors = replaceDescriptorCurrentValue(descriptors, descriptorId, nextValue);
    const nextOptions = buildProviderOptionSelectionsFromDescriptors(nextDescriptors) ?? [];
    void Haptics.selectionAsync();
    persistOptions(nextOptions);
  };

  const selectableEffortOptions =
    effortDescriptor?.type === "select"
      ? selectableProviderOptionChoices(effortDescriptor).filter((choice) =>
          effortDescriptor.id === promptTraits.primarySelectDescriptor?.id
            ? getTraitSelectChange(
                { ...promptTraits, descriptors },
                effortDescriptor,
                props.prompt,
                choice.id,
              ) !== null
            : true,
        )
      : [];

  const currentEffortValue =
    effortDescriptor?.type === "select"
      ? getProviderOptionCurrentValue(
          effortDescriptor,
          props.modelSelection,
          props.reportedModelSelection ?? null,
        )
      : undefined;

  const currentEffortIndex = Math.max(
    0,
    selectableEffortOptions.findIndex((choice) => choice.id === currentEffortValue),
  );
  const effortPromptControlled =
    promptTraits.ultrathinkPromptControlled &&
    effortDescriptor?.id === promptTraits.primarySelectDescriptor?.id;
  const currentEffortLabel = effortPromptControlled
    ? "Ultrathink"
    : (selectableEffortOptions[currentEffortIndex]?.label ??
      (typeof currentEffortValue === "string" ? currentEffortValue : ""));

  const speedChoices = speedSelect ? selectableProviderOptionChoices(speedSelect) : [];
  const rawSpeedValue = speedSelect
    ? getProviderOptionCurrentValue(
        speedSelect,
        props.modelSelection,
        props.reportedModelSelection ?? null,
      )
    : undefined;
  const currentSpeedValue = typeof rawSpeedValue === "string" ? rawSpeedValue : undefined;

  const hasSpeedSection =
    speedChoices.length > 0 || fastToggle !== null || ultracodeToggle !== null;
  const hasEffortSection =
    Boolean(
      effortDescriptor &&
      effortDescriptor.type === "select" &&
      (selectableEffortOptions.length > 0 || effortPromptControlled),
    ) || effortToggle !== null;
  const visibleGroups = groups
    .map((group) => ({
      ...group,
      visibleModels: group.models.filter(
        (option) =>
          (!option.isHidden && !option.isLegacy && !option.isUnavailable) ||
          (option.selection.instanceId === props.modelSelection.instanceId &&
            option.selection.model === props.modelSelection.model),
      ),
    }))
    .filter((group) => group.visibleModels.length > 0);
  const visibleModelCount = visibleGroups.reduce(
    (sum, group) => sum + group.visibleModels.length,
    0,
  );
  const estimatedContentHeight =
    88 +
    (hasEffortSection ? 92 : 0) +
    (hasSpeedSection ? 108 : 0) +
    visibleGroups.length * 38 +
    visibleModelCount * 50 +
    Math.max(insets.bottom, 20);
  const initialDetent = Math.min(
    0.82,
    Math.max(0.42, Math.ceil((estimatedContentHeight / Math.max(windowHeight, 600)) * 20) / 20),
  );

  return (
    <Sheet
      title={gt("Switch model")}
      headerMode="inline"
      initialDetent={initialDetent}
      onClose={props.onClose}
    >
      <ScrollView
        className="flex-1"
        contentContainerStyle={{
          paddingTop: 4,
          paddingBottom: Math.max(insets.bottom, 20),
          gap: 14,
        }}
      >
        {effortDescriptor &&
        effortDescriptor.type === "select" &&
        (selectableEffortOptions.length > 0 || effortPromptControlled) ? (
          <View className="mx-4 rounded-2xl bg-grouped-card" style={{ borderCurve: "continuous" }}>
            {selectableEffortOptions.length > 1 ? (
              <SliderRow
                icon="brain"
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Fallback for a provider-authored option label, which stays English.
                label={effortDescriptor.label || "Reasoning"}
                valueLabel={currentEffortLabel}
                min={0}
                max={selectableEffortOptions.length - 1}
                step={1}
                value={currentEffortIndex}
                disabled={effortPromptControlled}
                onChange={(index) => {
                  const target = selectableEffortOptions[index];
                  if (target) {
                    handleSelectDescriptorOption(effortDescriptor, target.id, { skipHaptic: true });
                  }
                }}
              />
            ) : (
              <View className="flex-row items-center justify-between px-4 py-3">
                <Text className="text-base text-foreground">
                  {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Fallback for a provider-authored option label, which stays English. */}
                  {effortDescriptor.label || "Reasoning"}
                </Text>
                <Text className="text-sm font-t3-medium text-foreground-muted">
                  {currentEffortLabel}
                </Text>
              </View>
            )}
            {effortPromptControlled ? (
              <Text className="px-4 pb-3 text-xs text-primary">
                <T>Ultrathink in the prompt controls the reasoning level</T>
              </Text>
            ) : null}
          </View>
        ) : effortToggle ? (
          <View
            className="mx-4 flex-row items-center justify-between rounded-2xl bg-grouped-card px-4 py-3"
            style={{ borderCurve: "continuous" }}
          >
            <Text className="min-w-0 flex-1 text-base text-foreground">{effortToggle.label}</Text>
            <ThemedSwitch
              value={effortToggle.currentValue === true}
              onValueChange={(next) => handleToggleBooleanOption(effortToggle.id, next)}
            />
          </View>
        ) : null}

        {hasSpeedSection ? (
          <View
            className="mx-4 gap-3 rounded-2xl bg-grouped-card p-4"
            style={{ borderCurve: "continuous" }}
          >
            <View className="flex-row items-center justify-between gap-2">
              <Text className="text-xs font-t3-semibold text-foreground-muted">
                <T>Speed mode</T>
              </Text>
              {ultracodeToggle ? (
                <View className="flex-row items-center gap-2">
                  <Text className="text-xs font-t3-medium text-foreground">
                    {ultracodeToggle.label}
                  </Text>
                  <ThemedSwitch
                    value={ultracodeToggle.currentValue === true}
                    onValueChange={(next) => handleToggleBooleanOption(ultracodeToggle.id, next)}
                  />
                </View>
              ) : null}
            </View>
            {speedSelect && speedChoices.length > 0 ? (
              <SegmentedControl<string>
                variant="card"
                options={speedChoices.map((choice) => ({
                  value: choice.id,
                  label: formatSpeedLabel(choice.id, choice.label, messages),
                }))}
                selected={currentSpeedValue ?? speedChoices[0]?.id ?? ""}
                onSelect={(value) => handleSelectDescriptorOption(speedSelect, value)}
              />
            ) : fastToggle ? (
              <SegmentedControl
                variant="card"
                options={[
                  { value: "normal", label: gt("Normal") },
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- Club shows speed-mode names in English in every language.
                  { value: "fast", label: "Fast" },
                ]}
                selected={fastToggle.currentValue === true ? "fast" : "normal"}
                onSelect={(value) => handleToggleBooleanOption(fastToggle.id, value === "fast")}
              />
            ) : null}
          </View>
        ) : null}

        {visibleGroups.map((group) => {
          const { visibleModels } = group;
          const firstModel = visibleModels[0];
          return (
            <View key={group.providerKey}>
              <View className="flex-row items-center gap-1.5 px-5 pb-1.5">
                <ProviderIcon
                  iconUrl={firstModel?.providerIconUrl}
                  provider={firstModel?.providerDriver}
                  size={14}
                />
                <Text className="text-xs font-t3-semibold text-foreground-muted">
                  {group.providerLabel}
                </Text>
              </View>
              {visibleModels.map((option, index) => {
                const active =
                  option.selection.instanceId === props.modelSelection.instanceId &&
                  option.selection.model === props.modelSelection.model;
                return (
                  <ModelRow
                    key={option.key}
                    option={option}
                    selected={active}
                    isFirst={index === 0}
                    isLast={index === visibleModels.length - 1}
                    onPress={() => handleSelectModel(option)}
                  />
                );
              })}
            </View>
          );
        })}
      </ScrollView>
    </Sheet>
  );
}
