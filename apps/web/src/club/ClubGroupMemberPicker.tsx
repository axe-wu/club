import {
  candidateKey,
  clubMemberDirectoryScope,
  collectRecentMembers,
  DIRECTORY_PAGE_SIZE,
  searchClubGroupMemberDirectory,
  setMemberSelected,
  withoutRecentMembers,
  type ClubGroupCandidate,
} from "@t3tools/client-runtime/club-member-directory";
import { BotIcon, SearchIcon, UserRoundIcon, XIcon } from "lucide-react";
import { msg, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { Checkbox } from "../components/ui/checkbox";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { m } from "../i18n/messages";
import { cn } from "../lib/utils";
import { useDebouncedValue } from "../state/queries";
import { ClubAvatar } from "./ClubAvatar";
import {
  searchClubHubAgents,
  searchClubHubUsers,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubStore";

export { DIRECTORY_PAGE_SIZE };

/** 去掉 Electron IPC 包装前缀，只保留面向用户的清晰错误说明。 */
export function formatClubHubError(reason: unknown, fallback: string): string {
  const raw = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "";
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*/u, "")
    .replace(/^[A-Za-z][A-Za-z0-9_]*Error:\s*/u, "")
    .trim();
  return cleaned || fallback;
}

export function MemberKindIcon({ kind }: { kind: ClubGroupCandidate["kind"] }) {
  const gt = useGT();
  return kind === "agent" ? (
    // oxlint-disable-next-line t3code/no-untranslated-copy -- "Agent" is a Club product term kept in every locale
    <BotIcon className="size-3.5 shrink-0 text-primary" aria-label="Agent" />
  ) : (
    <UserRoundIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label={gt("Member")} />
  );
}

export function ClubGroupMemberPicker({
  autoFocus = false,
  selected,
  onChange,
}: {
  autoFocus?: boolean;
  selected: readonly ClubGroupCandidate[];
  onChange: (selected: ClubGroupCandidate[]) => void;
}) {
  const gt = useGT();
  const hubState = useClubHubState();
  const rooms = useClubHubRooms();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [directory, setDirectory] = useState<{
    readonly key: string;
    readonly accountScope: string;
    readonly people: readonly ClubGroupCandidate[];
    readonly agents: readonly ClubGroupCandidate[];
    readonly hasMorePeople: boolean;
    readonly hasMoreAgents: boolean;
    readonly error: string;
  }>({
    key: "",
    accountScope: "",
    people: [],
    agents: [],
    hasMorePeople: false,
    hasMoreAgents: false,
    error: "",
  });

  const selectedKeys = new Set(selected.map(candidateKey));
  const typed = query.normalize("NFKC").trim();
  const debouncedQuery = useDebouncedValue(typed, 180);
  const accountScope = clubMemberDirectoryScope(hubState.url, hubState.userId);
  const requestKey = accountScope ? `${accountScope}:${debouncedQuery}` : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 同步查询 Hub 目录中的成员和当前用户的 Agent。
  useEffect(() => {
    if (!requestKey || !accountScope) return;
    return searchClubGroupMemberDirectory({
      searchUsers: searchClubHubUsers,
      searchAgents: searchClubHubAgents,
      query: debouncedQuery,
      selfUserId: hubState.userId,
      formatError: (reason, kind) =>
        formatClubHubError(
          reason,
          kind === "person" ? m(msg("Couldn't load members")) : m(msg("Couldn't load Agents")),
        ),
      publish: (result) => setDirectory({ ...result, key: requestKey, accountScope }),
    });
  }, [requestKey, accountScope, debouncedQuery, hubState.userId]);

  const sameAccount = accountScope !== "" && directory.accountScope === accountScope;
  const searching = requestKey !== "" && directory.key !== requestKey;
  const hasLoaded = sameAccount && directory.key !== "";
  const fetchedPeople = sameAccount ? directory.people : [];
  const fetchedAgents = sameAccount ? directory.agents : [];
  const hasMore = searching ? false : directory.hasMorePeople || directory.hasMoreAgents;
  const error = searching ? "" : directory.error;

  const recentPeople =
    !debouncedQuery && hasLoaded ? collectRecentMembers(rooms, hubState.userId, fetchedPeople) : [];
  const otherPeople = withoutRecentMembers(fetchedPeople, recentPeople);

  const isFiltering = debouncedQuery.length > 0;
  const flatMatches = isFiltering ? [...fetchedAgents, ...fetchedPeople] : [];
  const allResults = isFiltering
    ? flatMatches
    : [...recentPeople, ...fetchedAgents, ...otherPeople];

  const placeholder =
    selected.length > 0
      ? gt("Keep searching members")
      : gt("Search members by name, account, or ID");

  const setChecked = (candidate: ClubGroupCandidate, checked: boolean) => {
    const next = setMemberSelected(selected, candidate, checked);
    if (next !== null) onChange(next);
  };

  const renderRow = (candidate: ClubGroupCandidate) => (
    <label
      key={candidateKey(candidate)}
      className="flex h-8 min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-sm hover:bg-muted focus-within:bg-muted"
    >
      <ClubAvatar
        avatarId={candidate.id}
        name={candidate.name}
        avatarUrl={candidate.avatarUrl}
        size={24}
      />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="max-w-1/2 shrink-0 truncate text-foreground">{candidate.name}</span>
        <MemberKindIcon kind={candidate.kind} />
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
          {candidate.identifier}
        </span>
      </span>
      <Checkbox
        checked={selectedKeys.has(candidateKey(candidate))}
        disabled={searching}
        onCheckedChange={(checked) => setChecked(candidate, checked)}
      />
    </label>
  );

  return (
    <section className="min-w-0 space-y-2.5" aria-label={gt("Select members")}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{gt("Select members")}</h3>
        <span className="text-xs text-muted-foreground">
          {gt("Selected", { $context: "label before a count of selected members" })}{" "}
          <strong className="font-semibold text-foreground tabular-nums">{selected.length}</strong>
        </span>
      </div>

      {/* 仿微信选人搜索框：已选小头像内嵌左侧，点头像移除，空输入按退格删最后一个 */}
      <div
        className="relative flex min-h-9 w-full cursor-text items-center gap-1.5 rounded-lg border border-input bg-background px-2.5 py-1 text-sm text-foreground shadow-xs/5 ring-ring/24 transition-shadow focus-within:border-ring focus-within:shadow-none focus-within:ring-2 focus-within:ring-inset dark:bg-input/32"
        onClick={() => inputRef.current?.focus()}
      >
        {selected.length === 0 ? (
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <div
            className="flex max-w-[64%] shrink-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            aria-label={gt("Selected members")}
          >
            {selected.map((candidate) => (
              <Tooltip key={candidateKey(candidate)}>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={gt("Remove {name}", { name: candidate.name })}
                      onClick={(event) => {
                        event.stopPropagation();
                        setChecked(candidate, false);
                      }}
                      className="group relative size-6 shrink-0 cursor-pointer overflow-hidden rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                >
                  <ClubAvatar
                    avatarId={candidate.id}
                    name={candidate.name}
                    avatarUrl={candidate.avatarUrl}
                    size={24}
                  />
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 grid place-items-center bg-black/55 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                  >
                    <XIcon className="size-3" />
                  </span>
                </TooltipTrigger>
                <TooltipPopup>
                  {candidate.name}
                  {candidate.identifier ? ` · ${candidate.identifier}` : ""}
                </TooltipPopup>
              </Tooltip>
            ))}
          </div>
        )}
        <input
          ref={inputRef}
          type="search"
          autoFocus={autoFocus}
          value={query}
          aria-label={gt("Search members")}
          placeholder={placeholder}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Backspace" && query === "" && selected.length > 0) {
              const last = selected[selected.length - 1];
              if (last) {
                event.preventDefault();
                setChecked(last, false);
              }
              return;
            }
            if (event.key !== "Enter") return;
            // 始终阻止选人搜索框里的 Enter 触发外层表单提交建群；仅当当前关键词查询已落地且唯一命中时切换勾选。
            event.preventDefault();
            if (searching || typed !== debouncedQuery || !typed || allResults.length !== 1) return;
            const match = allResults[0];
            if (match) setChecked(match, !selectedKeys.has(candidateKey(match)));
          }}
          className="h-6 min-w-16 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none"
        />
      </div>

      <div
        className={cn(
          "h-56 space-y-0.5 overflow-y-auto rounded-lg bg-muted/50 p-1 transition-opacity",
          searching && allResults.length > 0 && "opacity-60",
        )}
        aria-label={gt("Available members")}
      >
        {isFiltering ? (
          flatMatches.map(renderRow)
        ) : (
          <>
            {recentPeople.length > 0 ? (
              <p className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
                {gt("Recent contacts")}
              </p>
            ) : null}
            {recentPeople.map(renderRow)}

            {fetchedAgents.length > 0 ? (
              <p className="px-2 pt-1.5 pb-0.5 text-xs font-medium text-muted-foreground">
                {gt("My Agents")}
              </p>
            ) : null}
            {fetchedAgents.map(renderRow)}

            {otherPeople.length > 0 && (recentPeople.length > 0 || fetchedAgents.length > 0) ? (
              <p className="px-2 pt-1.5 pb-0.5 text-xs font-medium text-muted-foreground">
                {gt("All members")}
              </p>
            ) : null}
            {otherPeople.map(renderRow)}
          </>
        )}

        {hasMore ? (
          <p className="px-2 py-1 text-center text-xs text-muted-foreground">
            {debouncedQuery
              ? gt("More than {count} members match. Keep typing to narrow it down.", {
                  count: DIRECTORY_PAGE_SIZE,
                })
              : gt(
                  "The directory shows only the first {count} members. Type a keyword to find someone.",
                  {
                    count: DIRECTORY_PAGE_SIZE,
                  },
                )}
          </p>
        ) : null}

        {allResults.length === 0 ? (
          <p role="status" className="px-2 py-2 text-sm text-muted-foreground">
            {searching || typed !== debouncedQuery
              ? gt("Searching", { $context: "member search in progress" })
              : error
                ? error
                : query.trim()
                  ? gt("No matching members")
                  : gt("No members available")}
          </p>
        ) : error ? (
          <p role="alert" className="px-2 py-1 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}
