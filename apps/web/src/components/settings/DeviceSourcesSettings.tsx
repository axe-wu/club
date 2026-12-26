import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { Fragment, useState, type ReactNode } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { m as resolveNow, type MessageResolver } from "../../i18n/messages";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import {
  AuthSettingsWriteScope,
  type DevicePlatform,
  type DevicePlatformAvailability,
  type DeviceServiceState,
  type EasDeviceHostConfig,
  type EnvironmentId,
  type ServerSettingsPatch,
  type SimlockDeviceHostConfig,
  type SshDeviceHostConfig,
} from "@t3tools/contracts";
import { ChevronDownIcon, MoreVertical, PlusIcon } from "lucide-react";

import { cn, randomUUID } from "../../lib/utils";
import { deviceEnvironment } from "../../state/device";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { AndroidIcon, AppleIcon } from "../Icons";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { incompleteListings } from "../device/DeviceSetup";
import { DeviceHostEditor } from "./DeviceHostEditor";
import {
  updateDeviceHosts,
  groupDeviceHosts,
  type DeviceHostGroup,
} from "./deviceHostsSettings.logic";
import { EasDeviceHostEditor } from "./EasDeviceHostEditor";
import {
  easSessionLimits,
  newEasDeviceHost,
  updateEasDeviceHosts,
} from "./easDeviceHostsSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { SimlockDeviceHostEditor } from "./SimlockDeviceHostEditor";
import {
  newSimlockDeviceHost,
  planSimlockDeviceHostSave,
  simlockLeaseLimits,
  updateSimlockDeviceHosts,
  type SimlockTokenEntry,
} from "./simlockDeviceHostsSettings.logic";
import { useHostConnectionChecks } from "./useHostConnectionChecks";

const deviceHostStatesAtom = environmentAtomList("web-device-host-states", (environmentId) =>
  deviceEnvironment.state({ environmentId, input: {} }),
);

const failureMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error
    ? (thrownErrorMessage(error, resolveNow) ?? error.message)
    : String(error);
};

/** Something on one environment that is in progress or needs a fix; a working source has none. */
interface SourceStatus {
  readonly tone: "pending" | "warning" | "error";
  readonly label: string;
  readonly detail?: string | undefined;
  readonly action?: { readonly label: string; readonly run: () => void } | undefined;
}

/** A source on one environment whose devices are on. */
interface SourceEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly added: boolean;
  readonly hostId?: string | undefined;
  readonly status?: SourceStatus | undefined;
  /** Unknown until the environment's hub has reached the source. */
  readonly platforms?: ReadonlyArray<DevicePlatformAvailability> | undefined;
  readonly state?: DeviceServiceState | undefined;
}

type PlatformState = "available" | "no_devices" | "unavailable";

function resolvePlatformState(
  environment: SourceEnvironment,
  platform: DevicePlatform,
): {
  readonly state: PlatformState;
  readonly availability: DevicePlatformAvailability | undefined;
} {
  const availability = environment.platforms?.find((candidate) => candidate.platform === platform);
  if (!availability?.available) return { state: "unavailable", availability };
  const hostId = environment.hostId;
  const serviceState = environment.state;
  const hasLiveVirtualDevice =
    hostId !== undefined &&
    (serviceState?.devices.some(
      (device) => device.hostId === hostId && device.platform === platform && !device.physical,
    ) ??
      false);
  if (hasLiveVirtualDevice) return { state: "available", availability };
  const hostStatusEntry = hostId !== undefined ? serviceState?.hostStatuses[hostId] : undefined;
  const hostReady =
    hostStatusEntry?.status === "ready" ||
    (hostId === "local" && serviceState?.hostStatus === "ready");
  const discoveryIncomplete = incompleteListings(hostStatusEntry).includes(platform);
  if (availability.hasVirtualDevices === false || (hostReady && !discoveryIncomplete)) {
    return { state: "no_devices", availability };
  }
  return { state: "available", availability };
}

interface SourceRow {
  readonly key: string;
  readonly title: string;
  readonly kind?: string;
  readonly description?: ReactNode;
  readonly environments: ReadonlyArray<SourceEnvironment>;
  /**
   * One machine or account every environment reaches the same way (an SSH host, Expo, a Simlock
   * pool), so its platforms are the same for all of them. Local simulators differ per machine.
   */
  readonly shared: boolean;
  readonly actions?: ReactNode;
  readonly expandedContent?: ReactNode;
}

type Editing =
  | {
      readonly kind: "ssh";
      readonly host: SshDeviceHostConfig;
      readonly original: SshDeviceHostConfig | null;
      /** Limits the save to these environments, for a host that differs between them. */
      readonly only?: ReadonlySet<EnvironmentId>;
    }
  | {
      readonly kind: "eas";
      readonly host: EasDeviceHostConfig;
      readonly isNew: boolean;
      /** Where the editor checks the Expo account: an environment that holds the host. */
      readonly environmentId: EnvironmentId;
    }
  | { readonly kind: "simlock"; readonly host: SimlockDeviceHostConfig; readonly isNew: boolean };

/** What a configured host is doing on one environment, when it is not simply working. */
function hostStatus(
  state: DeviceServiceState | undefined,
  hostId: string,
  resolve: MessageResolver = resolveNow,
): SourceStatus | undefined {
  if (!state) return { tone: "pending", label: resolve(msg("Loading")) };
  const status = state.hostStatuses[hostId];
  switch (status?.status) {
    case "ready": {
      const incomplete = incompleteListings(status);
      if (incomplete.length === 0) return undefined;
      const label =
        incomplete.length > 1
          ? resolve(msg("Device list may be incomplete"))
          : incomplete[0] === "ios"
            ? resolve(msg("iOS list may be incomplete"))
            : resolve(msg("Android list may be incomplete"));
      return { tone: "warning", label, detail: status.detail };
    }
    case "installing":
    case "starting":
      return { tone: "pending", label: resolve(msg("Starting")), detail: status.detail };
    case "failed":
      return {
        tone: "error",
        label: resolve(msg("Failed", { $context: "device host status" })),
        detail: status.detail,
      };
    default:
      return undefined;
  }
}

const hostPlatforms = (state: DeviceServiceState | undefined, hostId: string) =>
  state?.hosts.find((host) => host.id === hostId)?.platforms;

/**
 * Every device source the selected environments can open, one row each. A source configured on
 * several environments is one row; how it stands on each lives in the row's breakdown.
 */
export function DeviceSourcesSettings(props: {
  readonly supportsEas: boolean;
  readonly supportsSimlock: boolean;
  readonly embedded?: boolean;
  readonly localRowAction?: ReactNode;
  readonly localRowExpandedContent?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scope, environments, connectedEnvironments, environment: primary } = useSettingsScope();
  const projectScope = scope.kind === "project" || scope.kind === "checkout";
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const list = useAtomCommand(deviceEnvironment.list, { reportFailure: false });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const label = (environment: (typeof environments)[number]) =>
    settingsScopeEnvironmentLabel(environment, environments);
  const targets = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: label(environment),
    connected: environment.connection.phase === "connected",
  }));
  const { testConnection } = useHostConnectionChecks(targets);
  const ids = connectedEnvironments.map((environment) => environment.environmentId);
  const results = useAtomValue(deviceHostStatesAtom(environmentIdsKey(ids)));
  const members = connectedEnvironments.map((environment, index) => {
    const result = results[index];
    return {
      environmentId: environment.environmentId,
      label: label(environment),
      settings: environment.serverConfig?.settings,
      state: result ? Option.getOrUndefined(AsyncResult.value(result)) : undefined,
    };
  });
  // Environments with devices off are left out: the switch above already says so.
  const active = members.filter((member) => member.settings?.enableDeviceSupport);
  const simlockEnabled = members.some((member) => member.settings?.simlockDeviceHostsEnabled);
  // Like every scoped setting, a change reaches the connected environments and skips the rest.
  const disabled = projectScope || busy || members.length === 0;

  /** Writes one settings patch per environment; reports the environments it could not change. */
  const write = async (
    patches: ReadonlyArray<{ environmentId: EnvironmentId; patch: ServerSettingsPatch }>,
    failedTitle: string,
  ) => {
    if (projectScope) return false;
    const name = (environmentId: EnvironmentId) =>
      members.find((member) => member.environmentId === environmentId)?.label ?? environmentId;
    const unwritable = patches.filter(
      (patch) => !readEnvironmentScope(patch.environmentId, AuthSettingsWriteScope),
    );
    if (unwritable.length > 0) {
      toastManager.add({
        type: "error",
        title: failedTitle,
        description: gt("This connection cannot change settings on {environments}.", {
          environments: unwritable.map((patch) => name(patch.environmentId)).join(", "),
        }),
      });
      return false;
    }
    setBusy(true);
    const outcomes = await Promise.all(
      patches.map((patch) =>
        update({ environmentId: patch.environmentId, input: { patch: patch.patch } }),
      ),
    );
    setBusy(false);
    const failed = patches.flatMap((patch, index) => {
      const outcome = outcomes[index];
      return outcome && outcome._tag === "Failure"
        ? [`${name(patch.environmentId)}: ${failureMessage(outcome.cause)}`]
        : [];
    });
    if (failed.length === 0) return true;
    toastManager.add({ type: "error", title: failedTitle, description: failed.join("\n") });
    return false;
  };

  const saveSsh = async (
    host: SshDeviceHostConfig,
    remove: boolean,
    original = host,
    only?: ReadonlySet<EnvironmentId>,
  ) => {
    try {
      const saved = await write(
        members
          .filter((member) => !only || only.has(member.environmentId))
          .map((member) => ({
            environmentId: member.environmentId,
            patch: {
              deviceHosts: updateDeviceHosts(
                member.settings?.deviceHosts ?? [],
                host,
                remove,
                original,
              ),
            },
          })),
        remove ? gt("Device host not removed everywhere") : gt("Device host not saved everywhere"),
      );
      if (saved) setEditing(null);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Device host not saved"),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : String(error),
      });
    }
  };

  const saveEas = async (
    host: EasDeviceHostConfig,
    remove: boolean,
    previous?: EasDeviceHostConfig,
  ) => {
    const keepToken = previous !== undefined && host.accessToken === previous.accessToken;
    const saved = await write(
      members.map((member) => ({
        environmentId: member.environmentId,
        patch: {
          easDeviceHosts: updateEasDeviceHosts(
            member.settings?.easDeviceHosts ?? [],
            host,
            remove,
            keepToken,
          ),
        },
      })),
      remove ? gt("Expo host not removed everywhere") : gt("Expo host not saved everywhere"),
    );
    if (saved) setEditing(null);
  };

  const simlockEnvironments = members.map((member) => ({
    environmentId: member.environmentId,
    label: member.label,
    hosts: member.settings?.simlockDeviceHosts ?? [],
  }));
  const saveSimlock = async (
    host: SimlockDeviceHostConfig,
    tokens: ReadonlyMap<EnvironmentId, SimlockTokenEntry>,
  ) => {
    const plan = planSimlockDeviceHostSave(simlockEnvironments, host, tokens);
    if ("problem" in plan) return;
    const saved = await write(
      plan.patches.map((patch) => ({
        environmentId: patch.environmentId,
        patch: { simlockDeviceHosts: patch.hosts },
      })),
      gt("Simlock host not saved everywhere"),
    );
    if (saved) setEditing(null);
  };
  const removeSimlock = (host: SimlockDeviceHostConfig) =>
    void write(
      simlockEnvironments
        .filter((environment) => environment.hosts.some((candidate) => candidate.id === host.id))
        .map((environment) => ({
          environmentId: environment.environmentId,
          patch: { simlockDeviceHosts: updateSimlockDeviceHosts(environment.hosts, host, true) },
        })),
      gt("Simlock host not removed everywhere"),
    );

  const [testingHosts, setTestingHosts] = useState<ReadonlySet<string>>(new Set());
  const testSsh = async ({ host, members }: DeviceHostGroup) => {
    const check = testConnection(host);
    if (!check) return;
    // Every member's id, so the row that remains after an environment drops out stays pending.
    const ids = members.map((member) => member.host.id);
    setTestingHosts((current) => new Set([...current, ...ids]));
    const checked = await check.finally(() =>
      setTestingHosts((current) => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      }),
    );
    const failed = targets.filter((target) => checked[target.environmentId]?.status === "failed");
    toastManager.add({
      type: failed.length ? "error" : "success",
      title: failed.length
        ? gt(
            "{count, plural, one {{host}: {count} of {total} environments failed} other {{host}: {count} of {total} environments failed}}",
            { host: host.label, count: failed.length, total: targets.length },
          )
        : gt("{host}: connection checks passed", { host: host.label }),
      description: failed.length
        ? failed
            .map((target) => {
              const result = checked[target.environmentId];
              return `${target.label}: ${result?.status === "failed" ? result.error : gt("failed", { $context: "connection check result" })}`;
            })
            .join("\n")
        : gt("Connected or already available locally on each selected environment."),
    });
  };

  const retry = (environmentId: EnvironmentId, hostId: string) =>
    void list({ environmentId, input: { retryHostId: hostId } });

  const rowActions = (onEdit: () => void, onRemove: () => void, extra?: ReactNode) => (
    <>
      <Button size="sm" variant="outline" disabled={disabled} onClick={onEdit}>
        <T>Edit</T>
      </Button>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={disabled}
              aria-label={gt("More")}
            />
          }
        >
          <MoreVertical />
        </MenuTrigger>
        <MenuPopup align="end">
          {extra}
          <MenuItem variant="destructive" onClick={onRemove}>
            {gt("Remove", { $context: "verb, removes a device source" })}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );

  const rows: SourceRow[] = [];

  rows.push({
    key: "local",
    shared: false,
    title: gt("Local simulators"),
    ...(props.embedded
      ? {}
      : {
          description:
            members.length > 1
              ? gt("Simulators and emulators installed on each environment's own machine.")
              : gt("Simulators and emulators installed on this environment's machine."),
        }),
    ...(props.localRowAction ? { actions: props.localRowAction } : {}),
    ...(props.localRowExpandedContent ? { expandedContent: props.localRowExpandedContent } : {}),
    environments: active.map((member) => {
      const local = member.state?.hosts.find((host) => host.kind === "local");
      const status = local
        ? hostStatus(member.state, local.id, m)
        : hostStatus(member.state, "", m);
      return {
        environmentId: member.environmentId,
        label: member.label,
        added: true,
        hostId: local?.id,
        platforms: local?.platforms,
        state: member.state,
        status:
          status?.tone === "error"
            ? {
                ...status,
                action: {
                  label: gt("Refresh"),
                  run: () => void list({ environmentId: member.environmentId, input: {} }),
                },
              }
            : status,
      };
    }),
  });

  const grouped = groupDeviceHosts(
    members.map((member) => ({
      environmentId: member.environmentId,
      label: member.label,
      hosts: member.settings?.deviceHosts ?? [],
    })),
  );
  const sshGroups =
    grouped ??
    // Hosts that cannot be matched across environments stay one row per environment.
    members.flatMap((member) =>
      (member.settings?.deviceHosts ?? []).map((host) => ({
        host,
        members: [{ environmentId: member.environmentId, label: member.label, host }],
      })),
    );
  for (const group of sshGroups) {
    const host = group.host;
    const holders = new Set(group.members.map((member) => member.environmentId));
    const testing = group.members.some((member) => testingHosts.has(member.host.id));
    rows.push({
      key: `ssh:${host.id}:${group.members.map((member) => member.environmentId).join(",")}`,
      shared: true,
      title: host.label,
      kind: "SSH",
      description: host.target,
      environments: active.map((member) => {
        const held = group.members.find(
          (candidate) => candidate.environmentId === member.environmentId,
        );
        if (!held)
          return { environmentId: member.environmentId, label: member.label, added: false };
        const status = testing
          ? ({ tone: "pending", label: gt("Testing connection") } as const)
          : hostStatus(member.state, held.host.id, m);
        return {
          environmentId: member.environmentId,
          label: member.label,
          added: true,
          hostId: held.host.id,
          platforms: hostPlatforms(member.state, held.host.id),
          state: member.state,
          status:
            status?.tone === "error" && member.state?.supportsHostRetry
              ? {
                  ...status,
                  label: gt("Can't connect"),
                  action: {
                    label: gt("Retry"),
                    run: () => retry(member.environmentId, held.host.id),
                  },
                }
              : status,
        };
      }),
      actions: rowActions(
        () =>
          setEditing({ kind: "ssh", host, original: host, ...(grouped ? {} : { only: holders }) }),
        () => void saveSsh(host, true, host, holders),
        <MenuItem onClick={() => void testSsh(group)}>
          <T>Test connection</T>
        </MenuItem>,
      ),
    });
  }

  if (props.supportsEas) {
    const easHosts = new Map<string, EasDeviceHostConfig>();
    for (const member of members)
      for (const host of member.settings?.easDeviceHosts ?? [])
        if (!easHosts.has(host.id)) easHosts.set(host.id, host);
    for (const host of easHosts.values()) {
      const holders = members.filter((member) =>
        (member.settings?.easDeviceHosts ?? []).some((candidate) => candidate.id === host.id),
      );
      const [firstHolder] = holders;
      if (!firstHolder) continue;
      const checkOn = (
        holders.find((member) => member.environmentId === primary?.environmentId) ?? firstHolder
      ).environmentId;
      rows.push({
        key: `eas:${host.id}`,
        shared: true,
        title: host.label,
        kind: "Expo",
        description: easSessionLimits(host, m),
        environments: active.map((member) => {
          const added = (member.settings?.easDeviceHosts ?? []).some(
            (candidate) => candidate.id === host.id,
          );
          return {
            environmentId: member.environmentId,
            label: member.label,
            added,
            ...(added
              ? {
                  hostId: host.id,
                  status: hostStatus(member.state, host.id, m),
                  platforms: hostPlatforms(member.state, host.id),
                  state: member.state,
                }
              : {}),
          };
        }),
        actions: rowActions(
          () => setEditing({ kind: "eas", host, isNew: false, environmentId: checkOn }),
          () => void saveEas(host, true),
        ),
      });
    }
  }

  if (props.supportsSimlock && simlockEnabled) {
    const simlockHosts = new Map<string, SimlockDeviceHostConfig>();
    for (const environment of simlockEnvironments)
      for (const host of environment.hosts)
        if (!simlockHosts.has(host.id)) simlockHosts.set(host.id, host);
    for (const host of simlockHosts.values()) {
      const edit = () => setEditing({ kind: "simlock", host, isNew: false });
      rows.push({
        key: `simlock:${host.id}`,
        shared: true,
        title: host.label,
        kind: "Simlock",
        description: `${host.gatewayUrl.replace(/^https?:\/\//, "")} · ${simlockLeaseLimits(host, m)}`,
        environments: active.map((member) => {
          const held = (member.settings?.simlockDeviceHosts ?? []).find(
            (candidate) => candidate.id === host.id,
          );
          if (!held)
            return { environmentId: member.environmentId, label: member.label, added: false };
          return {
            environmentId: member.environmentId,
            label: member.label,
            added: true,
            hostId: host.id,
            platforms: hostPlatforms(member.state, host.id),
            state: member.state,
            // A blank token can still resolve to the machine's own, so the host's answer decides.
            status: hostStatus(member.state, host.id, m),
          };
        }),
        actions: rowActions(edit, () => removeSimlock(host)),
      });
    }
  }

  const addMenu = (
    <Menu>
      <MenuTrigger
        render={<Button size="sm" variant="outline" disabled={disabled || editing !== null} />}
      >
        <PlusIcon className="size-3.5" />{" "}
        {props.embedded ? <T>Add remote simulator</T> : <T>Add source</T>}
        <ChevronDownIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem
          onClick={() =>
            setEditing({
              kind: "ssh",
              host: { kind: "ssh", id: randomUUID(), label: "", target: "" },
              original: null,
            })
          }
        >
          <T>Machine over SSH</T>
        </MenuItem>
        {props.supportsEas ? (
          <MenuItem
            onClick={() =>
              primary &&
              setEditing({
                kind: "eas",
                host: newEasDeviceHost(randomUUID()),
                isNew: true,
                environmentId: primary.environmentId,
              })
            }
          >
            <T>Expo Simulators</T>
          </MenuItem>
        ) : null}
        {props.supportsSimlock && simlockEnabled ? (
          <MenuItem
            onClick={() =>
              setEditing({ kind: "simlock", host: newSimlockDeviceHost(randomUUID()), isNew: true })
            }
          >
            <T>Simlock pool (alpha)</T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );

  const editors =
    editing?.kind === "ssh" ? (
      <DeviceHostEditor
        key={editing.host.id}
        host={editing.host}
        isNew={editing.original === null}
        targets={targets}
        busy={busy}
        onSave={(host) => void saveSsh(host, false, editing.original ?? host, editing.only)}
        onClose={() => setEditing(null)}
      />
    ) : editing?.kind === "eas" ? (
      <EasDeviceHostEditor
        key={editing.host.id}
        environmentId={editing.environmentId}
        host={editing.host}
        isNew={editing.isNew}
        busy={busy}
        onSave={(host) => void saveEas(host, false, editing.isNew ? undefined : editing.host)}
        onClose={() => setEditing(null)}
      />
    ) : editing?.kind === "simlock" ? (
      <SimlockDeviceHostEditor
        key={editing.host.id}
        host={editing.host}
        isNew={editing.isNew}
        environments={simlockEnvironments}
        busy={busy}
        onSave={(host, tokens) => void saveSimlock(host, tokens)}
        onClose={() => setEditing(null)}
      />
    ) : null;

  if (props.embedded) {
    return (
      <div id="device-sources" className="py-2">
        <div className="mb-2 flex items-center justify-between gap-3">
          <span className="text-sm font-medium text-foreground">
            <T>Available simulators</T>
          </span>
          {addMenu}
        </div>
        <div className="overflow-hidden rounded-lg bg-muted/50">
          {rows.map((row) => (
            <DeviceSourceRow key={row.key} row={row} embedded />
          ))}
        </div>
        {editors}
      </div>
    );
  }

  return (
    <SettingsSection id="device-sources" title={gt("Device sources")} headerAction={addMenu}>
      {rows.map((row) => (
        <DeviceSourceRow key={row.key} row={row} />
      ))}
      {editors}
    </SettingsSection>
  );
}

const PLATFORMS = [
  { platform: "ios", label: "iOS", Icon: AppleIcon },
  { platform: "android", label: "Android", Icon: AndroidIcon },
] as const satisfies ReadonlyArray<{ platform: DevicePlatform; label: string; Icon: unknown }>;

/** The platforms a source offers: one icon each, solid where available, muted where not. */
function SourcePlatforms(props: { row: SourceRow }) {
  const added = props.row.environments.filter((environment) => environment.added);
  const known = added.filter((environment) => environment.platforms !== undefined);
  return PLATFORMS.filter(({ platform }) =>
    known.some((environment) =>
      environment.platforms?.some((candidate) => candidate.platform === platform),
    ),
  ).map((entry) => <PlatformIcon key={entry.platform} {...entry} row={props.row} known={known} />);
}

function PlatformIcon(props: {
  platform: DevicePlatform;
  label: string;
  Icon: (typeof PLATFORMS)[number]["Icon"];
  row: SourceRow;
  known: ReadonlyArray<SourceEnvironment>;
}) {
  const gt = useGT();
  const headingLabels = {
    Connected: gt("Connected"),
    Available: gt("Available", { $context: "device platform status" }),
    "No virtual devices": gt("No virtual devices"),
    "Not available": gt("Not available"),
    "Not added": gt("Not added"),
  };
  const resolved = (environment: SourceEnvironment) =>
    resolvePlatformState(environment, props.platform);
  const availability = (environment: SourceEnvironment) => resolved(environment).availability;
  const availableOn = props.known.filter(
    (environment) => resolved(environment).state === "available",
  );
  const noDevicesOn = props.known.filter(
    (environment) => resolved(environment).state === "no_devices",
  );
  const unavailableOn = props.known.filter(
    (environment) => resolved(environment).state === "unavailable",
  );
  const several = props.row.environments.length > 1;
  const available = availableOn.length > 0;
  const sdkReadyWithoutDevices = !available && noDevicesOn.length > 0;
  const partial = (available && availableOn.length < props.known.length) || sdkReadyWithoutDevices;
  // A shared source usually answers the same everywhere, so its answer is given once. Each
  // environment still signs in to it on its own, which is where they can differ.
  const sharedResolved = props.known.map(resolved).find((entry) => entry.availability);
  const sharedAnswer = sharedResolved?.availability;
  const uniform = props.known.every((environment) => {
    const entry = resolved(environment);
    return (
      entry.state === sharedResolved?.state && entry.availability?.reason === sharedAnswer?.reason
    );
  });
  const connected = props.row.environments.filter((environment) => environment.added);
  const notAdded = props.row.environments.filter((environment) => !environment.added);
  const noDeviceDetail = (entry: DevicePlatformAvailability | undefined) => {
    if (props.platform === "ios") {
      return gt(
        "Xcode is ready, but no iOS Simulator is available yet. Install a runtime in Xcode Settings → Components.",
      );
    }
    if (entry?.canCreateDefaultDevice) {
      return gt(
        "Android SDK is ready, but no virtual device exists yet. Open the simulator panel to create a standard phone (medium_phone) on demand, or create one with the Android CLI or Android Studio.",
      );
    }
    return gt(
      "Android SDK is ready, but no virtual device exists yet. Create one with the Android CLI (android emulator create medium_phone) or in Android Studio's Device Manager.",
    );
  };
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={100}
        render={
          <button
            type="button"
            aria-label={
              available
                ? gt("{source}: {platform} available", {
                    source: props.row.title,
                    platform: props.label,
                  })
                : sdkReadyWithoutDevices
                  ? gt("{source}: {platform} SDK ready, no virtual devices", {
                      source: props.row.title,
                      platform: props.label,
                    })
                  : gt("{source}: {platform} not available", {
                      source: props.row.title,
                      platform: props.label,
                    })
            }
            className={cn(
              "relative grid size-6 shrink-0 place-items-center rounded-md outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              available
                ? "text-foreground"
                : sdkReadyWithoutDevices
                  ? "text-muted-foreground"
                  : "text-muted-foreground/45",
            )}
          />
        }
      >
        <props.Icon className={cn("size-3.5", props.platform === "ios" && "-translate-y-px")} />
        {partial ? (
          <span
            aria-hidden
            className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-warning ring-2 ring-background"
          />
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" width="sm">
        <p className="text-sm font-medium">
          {available
            ? availableOn.length < props.known.length
              ? gt("{platform} available on some", { platform: props.label })
              : gt("{platform} available", { platform: props.label })
            : sdkReadyWithoutDevices
              ? gt("{platform} SDK ready · No virtual devices", { platform: props.label })
              : gt("{platform} not available", { platform: props.label })}
        </p>
        {props.row.shared ? (
          <>
            {uniform && sdkReadyWithoutDevices ? (
              <p className="mt-1 text-xs text-muted-foreground">{noDeviceDetail(sharedAnswer)}</p>
            ) : uniform && !available && sharedAnswer?.reason ? (
              <p className="mt-1 text-xs text-muted-foreground">{sharedAnswer.reason}</p>
            ) : null}
            {several ? (
              <dl className="mt-2 space-y-1.5 text-xs">
                {(
                  [
                    ...(uniform
                      ? ([["Connected", connected]] as const)
                      : ([
                          ["Available", availableOn],
                          ["No virtual devices", noDevicesOn],
                          ["Not available", unavailableOn],
                        ] as const)),
                    ["Not added", notAdded],
                  ] as const
                ).map(([heading, environments]) =>
                  environments.length > 0 ? (
                    <div key={heading}>
                      <dt className="text-muted-foreground">{headingLabels[heading]}</dt>
                      {environments.map((environment) => {
                        const reason =
                          heading === "Not available"
                            ? availability(environment)?.reason
                            : heading === "No virtual devices"
                              ? noDeviceDetail(availability(environment))
                              : undefined;
                        return (
                          <dd key={environment.environmentId}>
                            <span className="block truncate">{environment.label}</span>
                            {reason ? (
                              <span className="block text-muted-foreground">{reason}</span>
                            ) : null}
                          </dd>
                        );
                      })}
                    </div>
                  ) : null,
                )}
              </dl>
            ) : null}
          </>
        ) : several ? (
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
            {props.known.map((environment) => {
              const { state, availability: entry } = resolved(environment);
              return (
                <Fragment key={environment.environmentId}>
                  <dt className="text-muted-foreground">{environment.label}</dt>
                  <dd className={state === "available" ? "" : "text-muted-foreground"}>
                    {state === "available"
                      ? gt("Available", { $context: "device platform status" })
                      : state === "no_devices"
                        ? gt("SDK ready · No virtual devices")
                        : (entry?.reason ?? gt("Not available"))}
                  </dd>
                </Fragment>
              );
            })}
          </dl>
        ) : sdkReadyWithoutDevices ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {noDeviceDetail(availability(props.known[0]!))}
          </p>
        ) : !available ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {availability(props.known[0]!)?.reason ?? gt("Not set up on this machine.")}
          </p>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

function DeviceSourceRow(props: { row: SourceRow; embedded?: boolean }) {
  const gt = useGT();
  const { row, embedded } = props;
  const several = row.environments.length > 1;
  const issues = row.environments.filter(
    (environment): environment is SourceEnvironment & { status: SourceStatus } =>
      environment.status !== undefined,
  );
  const problems = issues.filter((environment) => environment.status.tone !== "pending");
  const pending = issues.find((environment) => environment.status.tone === "pending");
  const noDeviceNotices = row.environments.flatMap((environment) => {
    if (!environment.added || !environment.platforms) return [];
    const platforms = PLATFORMS.filter(
      ({ platform }) => resolvePlatformState(environment, platform).state === "no_devices",
    );
    if (platforms.length === 0) return [];
    return [{ environment, platforms }];
  });
  return (
    <div className="border-t border-border/60 first:border-t-0">
      <div
        className={cn(
          "flex items-center gap-3",
          embedded ? "px-3 py-2.5" : "px-3 py-3 sm:px-4 md:px-0",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <p className="truncate text-sm font-medium">{row.title}</p>
            {row.kind ? (
              <span className="shrink-0 rounded border border-border px-1 text-3xs uppercase tracking-wide text-muted-foreground">
                {row.kind}
              </span>
            ) : null}
          </div>
          {row.description ? (
            <p className="truncate text-xs text-muted-foreground">{row.description}</p>
          ) : null}
          {problems.map((environment) => (
            <p
              key={environment.environmentId}
              role="status"
              className={cn(
                "mt-1 flex flex-wrap items-center gap-1.5 text-xs",
                environment.status.tone === "error" ? "text-destructive" : "text-warning",
              )}
            >
              <span className="min-w-0 break-words">
                {several ? `${environment.label}: ` : ""}
                {environment.status.tone === "error" && !several && environment.status.detail
                  ? environment.status.detail
                  : environment.status.label}
              </span>
              {environment.status.tone === "warning" && environment.status.detail ? (
                <Popover>
                  <PopoverTrigger render={<InlineButton />}>
                    <T>Details</T>
                  </PopoverTrigger>
                  <PopoverPopup side="bottom" align="start" width="lg" padding="compact">
                    <p className="whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
                      {environment.status.detail}
                    </p>
                  </PopoverPopup>
                </Popover>
              ) : null}
              {environment.status.action ? (
                <InlineButton onClick={environment.status.action.run}>
                  {environment.status.action.label}
                </InlineButton>
              ) : null}
            </p>
          ))}
          {noDeviceNotices.map(({ environment, platforms }) => (
            <p
              key={`no-devices:${environment.environmentId}`}
              className="mt-1 text-xs text-warning-foreground"
            >
              {several ? `${environment.label}: ` : ""}
              {gt("{platforms} SDK ready, no virtual devices yet.", {
                platforms: platforms.map((entry) => entry.label).join(" / "),
              })}
            </p>
          ))}
        </div>
        {pending ? (
          <span
            role="status"
            className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
          >
            <Spinner size="xs" />
            {pending.status.label}
          </span>
        ) : (
          <div className="flex shrink-0 items-center gap-0.5">
            <SourcePlatforms row={row} />
          </div>
        )}
        {row.actions ? <div className="flex shrink-0 items-center gap-1">{row.actions}</div> : null}
      </div>
      {row.expandedContent ? (
        <div className="border-t border-border/60 p-3">{row.expandedContent}</div>
      ) : null}
    </div>
  );
}
