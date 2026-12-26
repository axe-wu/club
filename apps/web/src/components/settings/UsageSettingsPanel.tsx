import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import {
  updateUsageDisplayPreferences,
  useUsageDisplayPreferences,
  type UsageCardStyle,
  type UsageCurrency,
} from "../usage/usageDisplayPreferences";
import { UsageWorkspace } from "../usage/UsagePage";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsGroup } from "./SettingsGroup";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeSentence } from "./SettingsScopeSentence";
import {
  SettingsChoices,
  SettingsRow,
  SettingsSearchTargetBoundary,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { UsageProviderSettings } from "./UsageProviderSettings";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Shows the live usage & quota dashboard directly in Settings; rare preferences live in a compact dialog. */
export function UsageSettingsPanel() {
  const gt = useGT();
  const hash = useLocation({ select: (location) => location.hash.replace(/^#/, "") });
  const hasPreferenceTarget = hash.length > 0 && hash !== "usage";
  const [preferencesOpen, setPreferencesOpen] = useState(hasPreferenceTarget);
  const [lastSeenHash, setLastSeenHash] = useState(hash);
  if (hash !== lastSeenHash) {
    setLastSeenHash(hash);
    if (hasPreferenceTarget) {
      setPreferencesOpen(true);
    }
  }

  return (
    <>
      <UsageWorkspace
        embedded
        trailingAction={
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt("Settings")}
                  onClick={() => setPreferencesOpen(true)}
                />
              }
            >
              <SlidersHorizontalIcon className="size-4" aria-hidden />
            </TooltipTrigger>
            <TooltipPopup side="bottom">{gt("Settings")}</TooltipPopup>
          </Tooltip>
        }
      />
      <Dialog open={preferencesOpen} onOpenChange={setPreferencesOpen}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{gt("Settings")}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <SettingsSearchTargetBoundary>
              <div className="settings-page flex flex-col gap-6">
                <UsagePreferencesDialogBody />
              </div>
            </SettingsSearchTargetBoundary>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function UsagePreferencesDialogBody() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const usagePrefs = useUsageDisplayPreferences();
  const { connectedEnvironments } = useSettingsScope();

  return (
    <>
      <SettingsScopeSentence />
      <SettingsSection id="usage-limits" title={gt("Usage limits")}>
        <SettingsRow
          serverScoped
          {...setting("auto-resume-limited-threads")}
          help={gt(
            "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
          )}
          settingKeys={["autoResumeLimitedThreads"]}
          control={
            <ScopedSwitch
              settingKeys={["autoResumeLimitedThreads"]}
              checked={settings.autoResumeLimitedThreads}
              onCheckedChange={(checked) =>
                updateSettings({ autoResumeLimitedThreads: Boolean(checked) })
              }
              aria-label={gt("Resume after usage limits")}
            />
          }
        />
        <SettingsRow
          serverScoped
          {...setting("snooze-limited-threads")}
          help={gt(
            "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.",
          )}
          settingKeys={["snoozeLimitedThreads"]}
          control={
            <ScopedSwitch
              settingKeys={["snoozeLimitedThreads"]}
              checked={settings.snoozeLimitedThreads}
              onCheckedChange={(checked) =>
                updateSettings({ snoozeLimitedThreads: Boolean(checked) })
              }
              aria-label={gt("Snooze until limits reset")}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="usage-appearance" title={gt("Display")} variant="plain">
        <SettingsGroup>
          <SettingsRow
            id="usage-card-style"
            title={gt("Quota style")}
            control={
              <SettingsChoices
                value={usagePrefs.cardStyle}
                label={gt("Quota style")}
                options={[
                  ["led", gt("20-segment meter")],
                  ["bar", gt("Progress bar")],
                ]}
                onValueChange={(value) => {
                  if (value === "led" || value === "bar") {
                    updateUsageDisplayPreferences({ cardStyle: value as UsageCardStyle });
                  }
                }}
              />
            }
          />
          <SettingsRow
            id="usage-currency"
            title={gt("Display currency")}
            control={
              <SettingsChoices
                value={usagePrefs.currency}
                label={gt("Display currency")}
                options={[
                  ["CNY", gt("Chinese yuan (¥ CNY)")],
                  ["USD", gt("US dollar ($ USD)")],
                ]}
                onValueChange={(value) => {
                  if (value === "CNY" || value === "USD") {
                    updateUsageDisplayPreferences({ currency: value as UsageCurrency });
                  }
                }}
              />
            }
          />
          <SettingsRow
            id="usage-composer-entry"
            title={gt("Quota button")}
            help={gt("Show the quota button in direct chat, group chat, and task composers")}
            control={
              <Switch
                aria-label={gt("Quota button")}
                checked={usagePrefs.showComposerUsageButton}
                onCheckedChange={(showComposerUsageButton) =>
                  updateUsageDisplayPreferences({ showComposerUsageButton })
                }
              />
            }
          />
          <SettingsRow
            id="usage-model-picker-badges"
            title={gt("Model quota")}
            help={gt("Show the remaining quota for models and providers when switching models")}
            control={
              <Switch
                aria-label={gt("Model quota")}
                checked={usagePrefs.showModelPickerQuotaBadges}
                onCheckedChange={(showModelPickerQuotaBadges) =>
                  updateUsageDisplayPreferences({ showModelPickerQuotaBadges })
                }
              />
            }
          />
        </SettingsGroup>
      </SettingsSection>
      {connectedEnvironments.map((environment, index) => (
        <EnvironmentUsageProviderSettings
          key={environment.environmentId}
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
          showEnvironmentLabel={connectedEnvironments.length > 1}
          isSearchTarget={index === 0}
        />
      ))}
    </>
  );
}

function EnvironmentUsageProviderSettings({
  environmentId,
  environmentLabel,
  showEnvironmentLabel,
  isSearchTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentLabel: boolean;
  readonly isSearchTarget: boolean;
}) {
  const sources = useEnvironmentSettings(environmentId, (settings) => settings.usageLimitSources);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  return (
    <UsageProviderSettings
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      sources={sources}
      readOnly={!canWrite}
      showEnvironmentLabel={showEnvironmentLabel}
      isSearchTarget={isSearchTarget}
    />
  );
}
