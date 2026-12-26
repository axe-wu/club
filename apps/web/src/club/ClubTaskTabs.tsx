import { msg, useGT, useMessages } from "gt-react";
import { LightbulbIcon } from "lucide-react";

import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import type { ClubTaskSegment } from "./clubTaskState";

const tabs = [
  ["following", msg("Watching")],
  ["later", msg("Later")],
  ["completed", msg("Completed", { $context: "task tab" })],
  ["insights", msg("Insights")],
] as const;

export function ClubTaskTabs({
  segment,
  counts,
  completedUnread = false,
  onChange,
}: {
  segment: ClubTaskSegment;
  counts: { following: number; later: number };
  completedUnread?: boolean;
  onChange: (segment: ClubTaskSegment) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <div className="club-task-tabs">
      <ToggleGroup
        variant="default"
        value={[segment]}
        role="tablist"
        aria-label={gt("Task filter")}
      >
        {tabs.map(([id, label]) => (
          <Toggle
            key={id}
            value={id}
            role="tab"
            title={id === "insights" ? messages(label) : undefined}
            aria-selected={segment === id}
            onClick={() => onChange(id)}
          >
            {id === "insights" ? (
              <>
                <LightbulbIcon aria-hidden className="size-3.5 text-warning-foreground" />
                <span className="club-task-tab-insights-label">{messages(label)}</span>
              </>
            ) : (
              messages(label)
            )}
            {id === "following" || id === "later" ? (
              counts[id] > 0 ? (
                <span className="club-task-tab-count">{counts[id]}</span>
              ) : null
            ) : id === "completed" && completedUnread ? (
              <span className="club-task-tab-unread" aria-label={gt("Has unread results")} />
            ) : null}
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
}
