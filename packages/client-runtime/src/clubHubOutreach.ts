import {
  HUB_OUTREACH_MAX_TTL_MS,
  HUB_OUTREACH_MAX_TURNS,
  HUB_OUTREACH_MIN_TTL_MS,
  HubCustodyResult,
  type HubUser,
  type HubMessage,
  type HubOutreach,
  HubOutreachBlockResult,
  HubOutreachListResult,
  HubOutreachMessagesResult,
  HubOutreachPublicResult,
  HubOutreachResult,
  type HubOutreachEndReason,
  type HubOutreachPublic,
  type HubOutreachRequest,
  type HubOutreachState,
  type HubRoom,
  type HubRoomAttachment,
  type HubStartCustodyInput,
  type HubUpdateOutreachInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

// Agent 外派私聊的客户端调用与展示规则，桌面、网页、手机共用。
// Owner 看到外派任务（目标、状态、结论）；同事只看到一个普通私聊和轮次、时限。

/** 同一账号的任务、进度卡和逐条署名共享查询。只接受与发送者 ID 完全一致的资料。 */
export function makeOutreachProfileAtom(
  search: (input: { q: string; limit: number }) => Promise<readonly HubUser[]>,
) {
  const empty = Atom.make(Effect.undefined);
  const byId = Atom.family(({ id }: { ownerId: string; id: string }) =>
    Atom.make(
      Effect.tryPromise({
        try: () => search({ q: id, limit: 1 }),
        catch: (cause) => ({ cause }),
      }).pipe(
        Effect.retry({ times: 2, schedule: Schedule.exponential(500) }),
        Effect.map((users) => users.find((user) => user.id === id)),
      ),
    ),
  );
  return (ownerId: string | null, id: string | undefined) =>
    ownerId && id ? byId({ ownerId, id }) : empty;
}

export function legacyOutreachTitleId(
  title: string,
  target?: { targetUserId: string; targetName: string },
) {
  return target &&
    target.targetUserId === target.targetName &&
    title.startsWith(`外派：和${target.targetUserId}聊`)
    ? target.targetUserId
    : undefined;
}

export const CLUB_OUTREACH_MAX_TURNS = HUB_OUTREACH_MAX_TURNS;
const CLUB_OUTREACH_MIN_TTL_MINUTES = Math.ceil(HUB_OUTREACH_MIN_TTL_MS / 60_000);
const CLUB_OUTREACH_MAX_TTL_MINUTES = Math.floor(HUB_OUTREACH_MAX_TTL_MS / 60_000);
const CLUB_OUTREACH_MINUTE_STEP = 5;
export const CLUB_OUTREACH_HOUR_OPTIONS: ReadonlyArray<number> = Array.from(
  { length: Math.floor(CLUB_OUTREACH_MAX_TTL_MINUTES / 60) + 1 },
  (_, hour) => hour,
);
export const CLUB_OUTREACH_MINUTE_OPTIONS: ReadonlyArray<number> = Array.from(
  { length: 60 / CLUB_OUTREACH_MINUTE_STEP },
  (_, index) => index * CLUB_OUTREACH_MINUTE_STEP,
);

export type ClubHubOutreachTransport = (request: HubOutreachRequest) => Promise<unknown>;

const decodeList = Schema.decodeUnknownSync(HubOutreachListResult);
const decodeOne = Schema.decodeUnknownSync(HubOutreachResult);
const decodePublic = Schema.decodeUnknownSync(HubOutreachPublicResult);
const decodeMessages = Schema.decodeUnknownSync(HubOutreachMessagesResult);
const decodeBlock = Schema.decodeUnknownSync(HubOutreachBlockResult);
const decodeCustody = Schema.decodeUnknownSync(HubCustodyResult);

export function makeClubHubOutreachClient(send: ClubHubOutreachTransport) {
  return {
    list: async () => decodeList(await send({ op: "list" })).outreaches,
    read: async (outreachId: string) => decodeOne(await send({ op: "read", outreachId })).outreach,
    messages: async (outreachId: string, afterSeq?: number) =>
      decodeMessages(
        await send(
          afterSeq === undefined
            ? { op: "messages", outreachId }
            : { op: "messages", outreachId, afterSeq },
        ),
      ),
    terminate: async (outreachId: string) =>
      decodeOne(await send({ op: "terminate", outreachId })).outreach,
    end: async (outreachId: string) => decodePublic(await send({ op: "end", outreachId })).outreach,
    noteOnly: async (outreachId: string) =>
      decodePublic(await send({ op: "noteOnly", outreachId })).outreach,
    update: async (outreachId: string, patch: HubUpdateOutreachInput) =>
      decodeOne(await send({ op: "update", outreachId, ...patch })).outreach,
    block: async (agentId: string) => decodeBlock(await send({ op: "block", agentId })),
    unblock: async (agentId: string) => decodeBlock(await send({ op: "unblock", agentId })),
    blockStatus: async (agentId: string) => decodeBlock(await send({ op: "blockStatus", agentId })),
    custodyRead: async () => decodeCustody(await send({ op: "custodyRead" })).custody,
    custodyStart: async (input: HubStartCustodyInput) =>
      decodeCustody(await send({ op: "custodyStart", ...input })).custody,
    custodyStop: async () => decodeCustody(await send({ op: "custodyStop" })).custody,
  };
}
export type ClubHubOutreachClient = ReturnType<typeof makeClubHubOutreachClient>;

/** The local task thread that records an outreach on the Owner's node. */
const CLUB_OUTREACH_THREAD_PREFIX = "club-outreach:";

export function clubOutreachThreadId(outreachId: string): string {
  return `${CLUB_OUTREACH_THREAD_PREFIX}${outreachId}`;
}

/** The outreach id of a `club-outreach:<id>` thread (push target or local task), else null. */
export function clubOutreachIdFromThreadId(threadId: string | null | undefined): string | null {
  if (!threadId?.startsWith(CLUB_OUTREACH_THREAD_PREFIX)) return null;
  const id = threadId.slice(CLUB_OUTREACH_THREAD_PREFIX.length);
  return /^[A-Za-z0-9_-]{1,128}$/u.test(id) ? id : null;
}

const ENDED_STATES: ReadonlySet<HubOutreachState> = new Set([
  "done",
  "aborted",
  "exhausted",
  "terminated",
  "expired",
]);

export function isClubOutreachEnded(state: HubOutreachState): boolean {
  return ENDED_STATES.has(state);
}

/** Owner may terminate while waiting for approval or while active; closing is already saying goodbye. */
export function canTerminateClubOutreach(outreach: Pick<HubOutreach, "state">): boolean {
  return outreach.state === "active" || outreach.state === "pending_approval";
}

/** Only the initiating Owner may adjust goal, rounds or remaining time while an outreach (not once) is active. */
export function canEditClubOutreach(
  outreach: Pick<HubOutreach, "state" | "ownerUserId" | "mode">,
  currentUserId?: string | null,
): boolean {
  if (outreach.state !== "active" || outreach.mode === "once") return false;
  if (currentUserId !== undefined && currentUserId !== null) {
    return outreach.ownerUserId === currentUserId;
  }
  return true;
}

/** Colleague may actively end the current conversation while it is open. */
export function canTargetEndClubOutreach(
  outreach: Pick<HubOutreachPublic, "open"> | null | undefined,
): boolean {
  return outreach?.open === true;
}

function clampClubOutreachTtlMinutes(totalMinutes: number): number {
  const safe = Number.isFinite(totalMinutes) ? Math.round(totalMinutes) : 60;
  return Math.min(CLUB_OUTREACH_MAX_TTL_MINUTES, Math.max(CLUB_OUTREACH_MIN_TTL_MINUTES, safe));
}

export function snapClubOutreachTtlMinutes(totalMinutes: number): number {
  const safe = Number.isFinite(totalMinutes) ? totalMinutes : 60;
  const snapped = Math.round(safe / CLUB_OUTREACH_MINUTE_STEP) * CLUB_OUTREACH_MINUTE_STEP;
  return clampClubOutreachTtlMinutes(snapped);
}

export function splitClubOutreachTtlMinutes(totalMinutes: number): {
  readonly hours: number;
  readonly minutes: number;
} {
  const clamped = clampClubOutreachTtlMinutes(totalMinutes);
  const hours = Math.floor(clamped / 60);
  const minutes = clamped % 60;
  return { hours, minutes };
}

export function combineClubOutreachTtlMinutes(hours: number, minutes: number): number {
  const maxHours = Math.floor(CLUB_OUTREACH_MAX_TTL_MINUTES / 60);
  const clampedHours = Math.min(maxHours, Math.max(0, Math.floor(hours)));
  if (clampedHours >= maxHours) return CLUB_OUTREACH_MAX_TTL_MINUTES;
  const clampedMinutes = Math.min(59, Math.max(0, Math.floor(minutes)));
  const total = clampedHours * 60 + clampedMinutes;
  return Math.max(CLUB_OUTREACH_MIN_TTL_MINUTES, total);
}

export function clubOutreachRemainingTtlMinutes(expiresAt: string, now: number): number {
  const ms = clubOutreachRemainingMs(expiresAt, now);
  const rawMinutes = Math.ceil(ms / 60_000);
  return snapClubOutreachTtlMinutes(rawMinutes);
}

/** 汇总外派会话中对方发来的交付物附件（合并外派摘要与实时记录，按附件 ID 去重）。 */
export function collectOutreachDeliverables(
  outreachAttachments: ReadonlyArray<HubRoomAttachment> | undefined,
  messages: ReadonlyArray<Pick<HubMessage, "senderKind" | "senderId" | "attachments">>,
  selfAgentId?: string,
): ReadonlyArray<HubRoomAttachment> {
  const byId = new Map<string, HubRoomAttachment>();
  for (const attachment of outreachAttachments ?? []) {
    byId.set(attachment.id, attachment);
  }
  for (const message of messages) {
    const fromCounterpart =
      message.senderKind === "user" ||
      (message.senderKind === "agent" &&
        selfAgentId !== undefined &&
        message.senderId !== selfAgentId);
    if (!fromCounterpart) continue;
    for (const attachment of message.attachments ?? []) {
      if (!byId.has(attachment.id)) byId.set(attachment.id, attachment);
    }
  }
  return [...byId.values()];
}

export function clubOutreachDurationLabel(
  totalMinutes: number,
  resolve: MFunctionType = mFallback,
): string {
  const { hours, minutes } = splitClubOutreachTtlMinutes(totalMinutes);
  if (hours > 0 && minutes > 0) {
    return resolve(msg("{hours}h {minutes}m", { hours, minutes }));
  }
  if (hours > 0) {
    return resolve(msg("{hours}h", { hours }));
  }
  return resolve(msg("{minutes}m", { minutes }));
}

function clubOutreachRemainingMs(expiresAt: string, now: number): number {
  const end = Date.parse(expiresAt);
  return Number.isFinite(end) ? Math.max(0, end - now) : 0;
}

/** Hours and remaining minutes, keeping at least one minute while time remains. */
export function clubOutreachRemainingParts(ms: number): {
  readonly hours: number;
  readonly minutes: number;
} {
  if (ms <= 0) return { hours: 0, minutes: 0 };
  const totalMinutes = Math.max(1, Math.floor(ms / 60_000));
  return {
    hours: Math.floor(totalMinutes / 60),
    minutes: totalMinutes % 60,
  };
}

/**
 * The colleague's light budget line, e.g. "Chatted 1/5 rounds · 1h 30m left". No task terms: to the
 * colleague this is just a DM with a limit. Null once the conversation is closed.
 */
export function clubOutreachColleagueBudgetLabel(
  outreach: Pick<HubOutreachPublic, "open" | "usedTurns" | "maxTurns" | "expiresAt">,
  now: number,
  resolve: MFunctionType = mFallback,
): string | null {
  if (!outreach.open) return null;
  const used = Math.min(outreach.usedTurns, outreach.maxTurns);
  const remaining = clubOutreachRemainingParts(clubOutreachRemainingMs(outreach.expiresAt, now));
  if (remaining.hours > 0 && remaining.minutes > 0) {
    return resolve(
      msg("Chatted {used}/{max} rounds · {hours}h {minutes}m left", {
        used,
        max: outreach.maxTurns,
        hours: remaining.hours,
        minutes: remaining.minutes,
      }),
    );
  }
  if (remaining.hours > 0) {
    return resolve(
      msg("Chatted {used}/{max} rounds · {hours}h left", {
        used,
        max: outreach.maxTurns,
        hours: remaining.hours,
      }),
    );
  }
  return resolve(
    msg("Chatted {used}/{max} rounds · {minutes}m left", {
      used,
      max: outreach.maxTurns,
      minutes: remaining.minutes,
    }),
  );
}

/** The Owner's budget line on the progress card and task view. */
export function clubOutreachOwnerBudgetLabel(
  outreach: Pick<HubOutreach, "state" | "usedTurns" | "maxTurns" | "expiresAt">,
  now: number,
  resolve: MFunctionType = mFallback,
): string {
  const used = Math.min(outreach.usedTurns, outreach.maxTurns);
  const left = Math.max(0, outreach.maxTurns - used);
  if (outreach.state === "pending_approval") {
    return resolve(
      msg("Up to {max} rounds", {
        max: outreach.maxTurns,
      }),
    );
  }
  if (isClubOutreachEnded(outreach.state)) {
    return resolve(
      msg("Used {used}/{max} rounds", {
        used,
        max: outreach.maxTurns,
      }),
    );
  }
  const remaining = clubOutreachRemainingParts(clubOutreachRemainingMs(outreach.expiresAt, now));
  if (remaining.hours > 0 && remaining.minutes > 0) {
    return resolve(
      msg("{used}/{max} rounds used, {left} left · {hours}h {minutes}m left", {
        used,
        max: outreach.maxTurns,
        left,
        hours: remaining.hours,
        minutes: remaining.minutes,
      }),
    );
  }
  if (remaining.hours > 0) {
    return resolve(
      msg("{used}/{max} rounds used, {left} left · {hours}h left", {
        used,
        max: outreach.maxTurns,
        left,
        hours: remaining.hours,
      }),
    );
  }
  return resolve(
    msg("{used}/{max} rounds used, {left} left · {minutes}m left", {
      used,
      max: outreach.maxTurns,
      left,
      minutes: remaining.minutes,
    }),
  );
}

/** `msg()` descriptors; resolve where they render so a language switch updates them. */
const CLUB_OUTREACH_STATE_MESSAGES: Record<HubOutreachState, string> = {
  pending_approval: msg("Pending approval", { $context: "outreach state" }),
  active: msg("Chatting", { $context: "outreach state" }),
  closing: msg("Wrapping up", { $context: "outreach state" }),
  done: msg("Goal reached", { $context: "outreach state" }),
  aborted: msg("Ended early", { $context: "outreach state" }),
  exhausted: msg("Rounds used up", { $context: "outreach state" }),
  terminated: msg("Terminated", { $context: "outreach state" }),
  expired: msg("Time's up", { $context: "outreach state" }),
};

const BLOCKED_STATE_MESSAGE = msg("Colleague stopped receiving", { $context: "outreach state" });
const TARGET_ENDED_STATE_MESSAGE = msg("Colleague ended chat", { $context: "outreach state" });
const REJECTED_STATE_MESSAGE = msg("Declined", { $context: "outreach state" });
const REVOKED_STATE_MESSAGE = msg("Ended by recipient's owner", { $context: "outreach state" });
const OWNER_TAKEOVER_STATE_MESSAGE = msg("Taken over", { $context: "custody state" });
const NOTE_ONLY_STATE_MESSAGE = msg("Note-only", { $context: "custody state" });

export type ClubOutreachTone = "running" | "done" | "warning" | "muted";

export function clubOutreachStateLabel(
  outreach: Pick<HubOutreach, "state" | "endReason">,
  resolve: MFunctionType = mFallback,
): string {
  if (outreach.endReason === "blocked") return resolve(BLOCKED_STATE_MESSAGE);
  if (outreach.endReason === "target_ended") return resolve(TARGET_ENDED_STATE_MESSAGE);
  if (outreach.endReason === "rejected") return resolve(REJECTED_STATE_MESSAGE);
  if (outreach.endReason === "revoked") return resolve(REVOKED_STATE_MESSAGE);
  if (outreach.endReason === "owner_takeover") return resolve(OWNER_TAKEOVER_STATE_MESSAGE);
  if (outreach.endReason === "note_only") return resolve(NOTE_ONLY_STATE_MESSAGE);
  return resolve(CLUB_OUTREACH_STATE_MESSAGES[outreach.state]);
}

export function clubOutreachTone(
  outreach: Pick<HubOutreach, "state" | "endReason" | "flagged">,
): ClubOutreachTone {
  if (outreach.state === "active" || outreach.state === "closing") return "running";
  if (outreach.state === "pending_approval" || outreach.state === "aborted" || outreach.flagged) {
    return "warning";
  }
  if (outreach.state === "done") return "done";
  return "muted";
}

/** Why the outreach ended, in one sentence for the Owner; null while it is running. */
export function clubOutreachEndNote(
  outreach: Pick<HubOutreach, "state" | "endReason">,
  resolve: MFunctionType = mFallback,
): string | null {
  const reason: HubOutreachEndReason | "none" = outreach.endReason ?? "none";
  if (!isClubOutreachEnded(outreach.state)) return null;
  switch (reason) {
    case "goal":
      return resolve(msg("The agent reached the goal and said goodbye."));
    case "abuse":
      return resolve(
        msg("The agent ended the chat early because the colleague was abusive or off topic."),
      );
    case "exhausted":
      return resolve(msg("The round limit was reached."));
    case "terminated":
      return resolve(msg("You terminated this outreach."));
    case "expired":
      return resolve(msg("The time limit was reached."));
    case "blocked":
      return resolve(msg("The colleague chose to stop receiving messages from this agent."));
    case "target_ended":
      return resolve(msg("The colleague ended this conversation."));
    case "rejected":
      return resolve(msg("The other owner declined this request."));
    case "revoked":
      return resolve(msg("The other owner ended this conversation."));
    case "owner_takeover":
      return resolve(msg("You took over this conversation."));
    case "note_only":
      return resolve(msg("The colleague switched to leaving a note."));
    case "none":
      return null;
  }
}

/** Compact remaining time label for the active custody topbar pill and list preview. */
export function clubCustodyRemainingLabel(
  expiresAt: string | null,
  now: number,
  resolve: MFunctionType = mFallback,
): string {
  if (expiresAt === null) {
    return resolve(msg("Manual", { $context: "custody duration mode" }));
  }
  const remaining = clubOutreachRemainingParts(clubOutreachRemainingMs(expiresAt, now));
  if (remaining.hours > 0 && remaining.minutes > 0) {
    return resolve(
      msg("{hours}h {minutes}m", { hours: remaining.hours, minutes: remaining.minutes }),
    );
  }
  if (remaining.hours > 0) {
    return resolve(msg("{hours}h", { hours: remaining.hours }));
  }
  return resolve(msg("{minutes}m", { minutes: remaining.minutes }));
}

/** The DM's agent and its Owner for a colleague's `dm_agent` room. */
export function clubAgentDmPeer<
  M extends { readonly actorKind: "user" | "agent"; readonly actorId: string },
>(room: Pick<HubRoom, "kind" | "outreach">, members: ReadonlyArray<M>): M | undefined {
  if (room.kind !== "dm_agent") return undefined;
  const agentId = room.outreach?.agentId;
  return (
    members.find((member) => member.actorKind === "agent" && member.actorId === agentId) ??
    members.find((member) => member.actorKind === "agent")
  );
}

/** Resolves the peer member for a `dm_human` or `dm_agent` room (shared by desktop and mobile). */
export function resolveClubHubDmPeer<
  M extends { readonly actorKind: "user" | "agent"; readonly actorId: string },
>(
  room: Pick<HubRoom, "kind" | "outreach">,
  members: ReadonlyArray<M>,
  currentUserId: string | null,
): M | undefined {
  return room.kind === "dm_human"
    ? members.find((member) => member.actorKind === "user" && member.actorId !== currentUserId)
    : clubAgentDmPeer(room, members);
}

/** "{owner}'s agent" label under the agent's name in the colleague's list and header. */
export function clubAgentDmOwnerLabel(
  ownerName: string | null | undefined,
  resolve: MFunctionType = mFallback,
): string {
  const owner = ownerName?.trim();
  return owner
    ? resolve(msg("{owner}'s agent", { owner }))
    : resolve(msg("Agent", { $context: "label for a colleague's agent in a DM" }));
}

/** Direct human-to-agent DMs (without outreach) and open outreach DMs accept messages. */
export function clubAgentDmCanCompose(room: Pick<HubRoom, "kind" | "outreach">): boolean {
  return room.kind !== "dm_agent" || room.outreach == null || room.outreach.open === true;
}
