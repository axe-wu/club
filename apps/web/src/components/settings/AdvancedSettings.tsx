import { T } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { useSettingsSearchTargetId } from "./settingsLayout";

/**
 * Folds power-user rows at the end of a section. `targetIds` names the search targets inside, so a
 * search jump opens the fold before its row mounts.
 */
export function AdvancedSettings({
  targetIds,
  children,
  resetAction,
}: {
  readonly targetIds: ReadonlyArray<string>;
  readonly children: ReactNode;
  readonly resetAction?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const searchTargetId = useSettingsSearchTargetId();
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(null);
  if (seenSearchTargetId !== searchTargetId) {
    setSeenSearchTargetId(searchTargetId);
    if (searchTargetId !== null && targetIds.includes(searchTargetId)) setOpen(true);
  }

  return (
    <div className="settings-advanced">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="settings-advanced-actions">
          <CollapsibleTrigger>
            <T>Advanced</T> <ChevronRightIcon aria-hidden />
          </CollapsibleTrigger>
          {resetAction}
        </div>
        <CollapsiblePanel animate={false}>{children}</CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
