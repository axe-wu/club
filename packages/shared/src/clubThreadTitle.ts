export interface ClubTitledThread {
  readonly title: string;
  readonly club?:
    | {
        readonly kind: string;
        readonly agentId?: string | undefined;
      }
    | undefined;
}

export type ClubNamedAgentMap = Readonly<Record<string, { readonly name: string }>>;

/**
 * Own Agent DM (`club.kind === "dm"`) titles derive from the live Agent profile name
 * (`clubAgents[agentId].name`), falling back to `thread.title` when no profile matches.
 */
export function resolveClubThreadTitle(
  thread: ClubTitledThread,
  clubAgents?: ClubNamedAgentMap | undefined,
): string {
  if (thread.club?.kind === "dm" && thread.club.agentId && clubAgents !== undefined) {
    const agent = Object.hasOwn(clubAgents, thread.club.agentId)
      ? clubAgents[thread.club.agentId]
      : undefined;
    const name = agent?.name.trim();
    if (name) return name;
  }
  return thread.title;
}
