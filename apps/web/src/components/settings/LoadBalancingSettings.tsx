import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { LockOpenIcon } from "lucide-react";

import {
  useClientSettings,
  useClientSettingsHydrated,
  usePrimarySettings,
  useUpdatePrimarySettings,
  updateClientSettings,
} from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { useProjects } from "~/state/entities";
import type { EnvironmentPresentation } from "~/state/environments";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useSearchableSetting } from "./settingsSearch";

const preferences = [
  { value: 100, label: msg("Prefer") },
  { value: 50, label: msg("Normal", { $context: "load balancing preference" }) },
  { value: 25, label: msg("Less often") },
  { value: 0, label: msg("Manual only") },
] as const;

const summaryLabels = {
  100: msg("{environment} prefer"),
  25: msg("{environment} less often"),
  0: msg("{environment} manual only"),
} as const;

type LoadPreference = (typeof preferences)[number]["value"];

function loadPreferenceForWeight(weight: number | undefined): LoadPreference {
  if (weight === undefined || weight === 50) return 50;
  if (weight === 0) return 0;
  return weight < 50 ? 25 : 100;
}

function summarizeLoadPreferences(
  environments: ReadonlyArray<Pick<EnvironmentPresentation, "environmentId" | "label">>,
  weights: Readonly<Record<string, number>>,
  resolve: MessageResolver,
): string | null {
  const parts = environments.flatMap((environment) => {
    const preference = loadPreferenceForWeight(weights[environment.environmentId]);
    return preference === 50
      ? []
      : [resolve(summaryLabels[preference], { environment: environment.label })];
  });
  return parts.length === 0 ? null : parts.join(" · ");
}

export function LoadBalancingSettings({
  environments,
}: {
  environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const settings = useClientSettings((current) => ({
    loadBalancingEnabled: current.loadBalancingEnabled,
    loadBalancingWeights: current.loadBalancingWeights,
  }));
  const primarySettings = usePrimarySettings((current) => ({
    loadBalancingEnabled: current.loadBalancingEnabled,
    loadBalancingWeights: current.loadBalancingWeights,
    loadBalancingLocalOnlyProjects: current.loadBalancingLocalOnlyProjects,
  }));
  const updatePrimarySettings = useUpdatePrimarySettings();
  const projects = useProjects();
  const settingsHydrated = useClientSettingsHydrated();
  const gt = useGT();
  const m = useMessages();
  const items = preferences.map((entry) => ({ ...entry, label: m(entry.label) }));

  const effectiveEnabled = settings.loadBalancingEnabled || primarySettings.loadBalancingEnabled;
  const effectiveWeights = {
    ...primarySettings.loadBalancingWeights,
    ...settings.loadBalancingWeights,
  };
  const lockedProjectKeys = Object.entries(primarySettings.loadBalancingLocalOnlyProjects)
    .filter(([, locked]) => locked === true)
    .map(([key]) => key);

  if (environments.length < 2 && lockedProjectKeys.length === 0) return null;

  const projectLabelForKey = (key: string) => {
    const byCanonical = projects.find(
      (project) => project.repositoryIdentity?.canonicalKey === key,
    );
    if (byCanonical) return byCanonical.title;
    if (key.startsWith("project:")) {
      const id = key.slice("project:".length);
      const byId = projects.find((project) => project.id === id);
      if (byId) return byId.title;
    }
    return key;
  };

  const setLoadBalancingEnabled = (loadBalancingEnabled: boolean) => {
    updateClientSettings({ loadBalancingEnabled });
    updatePrimarySettings({ loadBalancingEnabled, loadBalancingWeights: effectiveWeights });
  };

  const setMachineWeight = (environmentId: string, weight: LoadPreference) => {
    const nextWeights = {
      ...effectiveWeights,
      [environmentId]: weight,
    };
    updateClientSettings({ loadBalancingWeights: nextWeights });
    updatePrimarySettings({
      loadBalancingEnabled: effectiveEnabled,
      loadBalancingWeights: nextWeights,
    });
  };

  const unlockLocalOnlyProject = (key: string) => {
    updatePrimarySettings({
      loadBalancingLocalOnlyProjects: {
        [key]: null,
      },
    });
  };

  const { id, title } = searchableSetting("load-balancing");
  return (
    <FoldedSettingsSection
      id={id}
      title={title}
      summary={
        effectiveEnabled
          ? summarizeLoadPreferences(environments, effectiveWeights, m)
          : gt("Off", { $context: "load balancing is turned off" })
      }
      control={
        <Switch
          aria-label={gt("Automatically balance load")}
          checked={effectiveEnabled}
          disabled={!settingsHydrated}
          onCheckedChange={setLoadBalancingEnabled}
        />
      }
    >
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          New threads and Club tasks start on the machine with the most free CPU and memory,
          weighted by each machine's preference.
        </T>
      </p>
      {environments.map((environment) => (
        <EnvironmentRow
          key={environment.environmentId}
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          label={environment.label}
          subtitle={<EnvironmentTransportLabel environment={environment} />}
        >
          <Select
            items={items}
            value={loadPreferenceForWeight(effectiveWeights[environment.environmentId])}
            disabled={!settingsHydrated || !effectiveEnabled}
            onValueChange={(value) => {
              if (value === null) return;
              setMachineWeight(environment.environmentId, value);
            }}
          >
            <SelectTrigger
              size="xs"
              className="w-32"
              aria-label={gt("{environment} load preference", { environment: environment.label })}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {items.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </EnvironmentRow>
      ))}
      {lockedProjectKeys.length > 0 ? (
        <div
          data-load-balancing-local-locks=""
          className="border-t border-border/60 px-3 py-2.5 sm:px-4"
        >
          <p className="mb-2 text-xs font-medium text-muted-foreground">
            {gt("Projects pinned to this machine")}
          </p>
          <div className="flex flex-col gap-1.5">
            {lockedProjectKeys.map((key) => {
              const label = projectLabelForKey(key);
              return (
                <div
                  key={key}
                  className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium text-foreground">{label}</p>
                    {label !== key ? (
                      <p className="truncate text-2xs text-muted-foreground">{key}</p>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => unlockLocalOnlyProject(key)}
                  >
                    <LockOpenIcon aria-hidden className="size-3" />
                    {gt("Unlock")}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </FoldedSettingsSection>
  );
}
