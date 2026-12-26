import {
  clubUntrackedDeliverableDirectories,
  type ClubDeliverablesGitStatusInput,
} from "@t3tools/client-runtime/club-deliverables";
import type { EnvironmentId } from "@t3tools/contracts";

import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";

/** Lists the new folders git status collapses to `folder/`, so their files can be deliverables. */
export function useClubUntrackedDirectoryFiles(
  environmentId: EnvironmentId,
  cwd: string | null,
  gitStatus: ClubDeliverablesGitStatusInput | null,
): ReadonlyArray<string> {
  const directories = cwd ? clubUntrackedDeliverableDirectories({ gitStatus }) : [];
  const list = (directoryPath: string | undefined) =>
    cwd && directoryPath
      ? projectEnvironment.listEntries({ environmentId, input: { cwd, directoryPath } })
      : null;
  // One slot per folder `clubUntrackedDeliverableDirectories` can return.
  const first = useEnvironmentQuery(list(directories[0]));
  const second = useEnvironmentQuery(list(directories[1]));
  const third = useEnvironmentQuery(list(directories[2]));
  return [first, second, third].flatMap((query) =>
    (query.data?.entries ?? []).filter((entry) => entry.kind === "file").map((entry) => entry.path),
  );
}
