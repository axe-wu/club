import type { HubConnectionState, HubUser } from "@t3tools/contracts";

export interface ClubMembersDirectoryCacheEntry {
  readonly key: string;
  readonly items: readonly HubUser[];
  readonly error: string;
}

export interface ClubMembersDirectoryInitialCache {
  readonly key: string;
  readonly items: readonly HubUser[];
}

export interface ClubMembersDirectoryView {
  readonly hubConnected: boolean;
  readonly initialCacheKey: string;
  readonly requestKey: string;
  readonly hasCachedPeople: boolean;
  readonly loadingPeople: boolean;
  readonly people: readonly HubUser[];
  readonly peopleError: string;
}

export function resolveClubMembersDirectoryView(input: {
  readonly hubState: HubConnectionState;
  readonly debouncedQuery: string;
  readonly directory: ClubMembersDirectoryCacheEntry;
  readonly cachedInitialDirectory: ClubMembersDirectoryInitialCache | null;
}): ClubMembersDirectoryView {
  const { hubState, debouncedQuery, directory, cachedInitialDirectory } = input;
  const hubConnected = hubState.status === "connected";
  const hubSessionKey = hubState.url && hubState.userId ? `${hubState.url}:${hubState.userId}` : "";
  const initialCacheKey = hubSessionKey ? `${hubSessionKey}:` : "";
  const requestKey = hubSessionKey ? `${hubSessionKey}:${debouncedQuery}` : "";

  const effectiveDirectory =
    requestKey !== "" && directory.key === requestKey
      ? directory
      : initialCacheKey !== "" &&
          debouncedQuery === "" &&
          cachedInitialDirectory !== null &&
          cachedInitialDirectory.key === initialCacheKey
        ? { key: cachedInitialDirectory.key, items: cachedInitialDirectory.items, error: "" }
        : null;

  const hasCachedPeople = effectiveDirectory !== null && effectiveDirectory.error === "";
  return {
    hubConnected,
    initialCacheKey,
    requestKey,
    hasCachedPeople,
    loadingPeople: hubConnected && effectiveDirectory === null,
    people: effectiveDirectory ? effectiveDirectory.items : [],
    peopleError: effectiveDirectory ? effectiveDirectory.error : "",
  };
}
