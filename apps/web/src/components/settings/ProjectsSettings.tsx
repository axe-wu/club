import { getAddProjectInitialQuery } from "@t3tools/client-runtime/operations/projects";
import { useState, type ReactNode } from "react";
import {
  ClubProjectBrowseButton,
  useRegisterExistingProject,
} from "../../club/ClubProjectDirectory";
import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { Select, SelectTrigger, SelectPopup, SelectItem, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { AuthOrchestrationOperateScope, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { LayersIcon, PlusIcon } from "lucide-react";

import { Button } from "../ui/button";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsPageContainer } from "./settingsLayout";
import {
  ALL_ENVIRONMENTS_VALUE,
  selectEnvironmentAxis,
  settingsScopeEnvironmentLabel,
} from "./settingsScopeAxis";

export function ProjectsSettings() {
  const gt = useGT();
  const { search: value, scope, selectScope } = useSettingsScope();
  const unavailable =
    scope.kind === "unavailable" ? (
      <SettingsPageContainer>
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{scope.message}</p>
          {value.machine || value.checkout ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => selectScope(selectEnvironmentAxis(value, ALL_ENVIRONMENTS_VALUE))}
            >
              <LayersIcon />
              <T>Show all environments</T>
            </Button>
          ) : null}
        </div>
      </SettingsPageContainer>
    ) : null;
  // Keep the panel mounted so it can follow members when regrouping changes the project key.
  const projectScope =
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    (scope.kind === "unavailable" &&
      (scope.reason === "project-missing" || scope.reason === "checkout-missing"));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {value.project && projectScope ? (
        <ProjectSettingsPanel
          action={<AddExistingProject />}
          projectKey={value.project}
          environmentId={value.machine ? EnvironmentId.make(value.machine) : null}
          checkoutKey={value.checkout ?? null}
          unavailable={unavailable}
        />
      ) : unavailable ? (
        unavailable
      ) : (
        <SettingsScopeNotice target="project" action={<AddExistingProject />}>
          {gt("Projects")}
        </SettingsScopeNotice>
      )}
    </div>
  );
}

function AddExistingProject() {
  const gt = useGT();
  const { connectedEnvironments, search } = useSettingsScope();
  const primary = usePrimaryEnvironmentId();
  const allowed = useEnvironmentsWithScope(connectedEnvironments, AuthOrchestrationOperateScope);
  const machines = connectedEnvironments.filter((e) => allowed.has(e.environmentId));
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const machine =
    machines.length === 1
      ? machines[0]
      : machines.find((e) => e.environmentId === (picked ?? search.machine ?? primary));
  const label = (
    <>
      <PlusIcon />
      {gt("Add existing project")}
    </>
  );
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {machines.length > 1 && (
        <Select value={machine?.environmentId ?? null} onValueChange={(value) => setPicked(value)}>
          <SelectTrigger aria-label={gt("Choose a machine")} className="max-w-48">
            <SelectValue>
              {machine ? settingsScopeEnvironmentLabel(machine, machines) : gt("Choose a machine")}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {machines.map((e) => (
              <SelectItem key={e.environmentId} value={e.environmentId}>
                {settingsScopeEnvironmentLabel(e, machines)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      {machine ? (
        <AddProjectFolder key={machine.environmentId} environmentId={machine.environmentId}>
          {label}
        </AddProjectFolder>
      ) : (
        <Button
          variant="outline"
          size="xs"
          disabled
          title={
            machines.length ? gt("Choose a machine") : gt("This connection cannot add projects.")
          }
        >
          {label}
        </Button>
      )}
    </div>
  );
}

function AddProjectFolder({
  environmentId,
  children,
}: {
  environmentId: EnvironmentId;
  children: ReactNode;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const register = useRegisterExistingProject(environmentId);
  const [busy, setBusy] = useState(false);
  const add = async (path: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await register(path);
      if (result.kind === "error")
        toastManager.add({ type: "error", title: result.message, description: result.detail });
      if (result.kind === "scratch")
        toastManager.add({
          type: "error",
          title: gt("Cannot add project"),
          description: gt("No project"),
        });
      if (result.kind === "existing")
        toastManager.add({
          type: "info",
          title: gt("Already added {name}", { name: result.title }),
        });
    } finally {
      setBusy(false);
    }
  };
  return (
    <ClubProjectBrowseButton
      environmentId={environmentId}
      initialPath={getAddProjectInitialQuery(
        environment?.serverConfig?.settings.addProjectBaseDirectory,
      )}
      disabled={busy}
      onSelect={(path) => void add(path)}
    >
      {children}
    </ClubProjectBrowseButton>
  );
}
