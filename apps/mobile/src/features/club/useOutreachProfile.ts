import { useAtomValue } from "@effect/atom-react";
import {
  legacyOutreachTitleId,
  makeOutreachProfileAtom,
} from "@t3tools/client-runtime/club-hub-outreach";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AsyncResult } from "effect/reactivity";
import { searchClubHubUsers, useClubHubState, getClubHubKnownUser } from "./clubHubClient";

const profileAtom = makeOutreachProfileAtom(searchClubHubUsers);

export function useOutreachProfile(id: string | undefined) {
  const { status, userId } = useClubHubState();
  const result = useAtomValue(profileAtom(status === "connected" ? userId : null, id));
  return AsyncResult.getOrElse(result, () => (userId && id ? getClubHubKnownUser(id) : undefined));
}

export function useOutreachTaskTitle(task: EnvironmentThreadShell | null) {
  const title = task?.title ?? "";
  const id = legacyOutreachTitleId(
    title,
    task?.club?.kind === "task" ? task.club.outreach : undefined,
  );
  const profile = useOutreachProfile(id);
  return id && profile?.name ? title.replace(id, () => profile.name) : title;
}
