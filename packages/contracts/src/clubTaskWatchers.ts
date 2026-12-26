import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ClubTaskWatcherKind = Schema.Literals([
  "task_track",
  "scheduled_watch",
  "pr_watch",
  "workflow_run_watch",
]);
export type ClubTaskWatcherKind = typeof ClubTaskWatcherKind.Type;

export const ClubTaskWatcherSourceKind = Schema.Literals(["dm", "task", "room"]);
export type ClubTaskWatcherSourceKind = typeof ClubTaskWatcherSourceKind.Type;

export const ClubTaskWatcherItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ClubTaskWatcherKind,
  watcherAgentId: TrimmedNonEmptyString,
  watcherAgentName: TrimmedNonEmptyString,
  watcherAgentAvatarUrl: Schema.String,
  sourceSessionKind: ClubTaskWatcherSourceKind,
  sourceSessionId: TrimmedNonEmptyString,
  sourceLabel: TrimmedNonEmptyString,
  note: Schema.NullOr(Schema.String),
  scheduleSummary: Schema.NullOr(Schema.String),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: IsoDateTime,
  canCancel: Schema.Boolean,
});
export type ClubTaskWatcherItem = typeof ClubTaskWatcherItem.Type;

export const ClubTaskWatchersListInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  hubRoomId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ClubTaskWatchersListInput = typeof ClubTaskWatchersListInput.Type;

export const ClubTaskWatchersListResult = Schema.Struct({
  watchers: Schema.Array(ClubTaskWatcherItem),
});
export type ClubTaskWatchersListResult = typeof ClubTaskWatchersListResult.Type;

export const ClubTaskWatchersCancelInput = Schema.Struct({
  kind: ClubTaskWatcherKind,
  id: TrimmedNonEmptyString,
  taskThreadId: Schema.optionalKey(ThreadId),
  hubRoomId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ClubTaskWatchersCancelInput = typeof ClubTaskWatchersCancelInput.Type;

export const ClubTaskWatchersCancelResult = Schema.Struct({
  ok: Schema.Boolean,
});
export type ClubTaskWatchersCancelResult = typeof ClubTaskWatchersCancelResult.Type;

export class ClubTaskWatchersError extends Schema.TaggedError<ClubTaskWatchersError>()(
  "ClubTaskWatchersError",
  {
    message: Schema.String,
  },
) {}
