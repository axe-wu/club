import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/** 连续忽略 Dreaming 建议卡片的指数冷却天数。 */
export const DREAM_COOLDOWN_DAYS = [1, 3, 7, 14] as const;

export interface ClubMemoryDreamStateRow {
  readonly ownerScopeId: string;
  readonly lastDreamAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly lastScannedMessageAt: string | null;
  readonly consecutiveDeclines: number;
  readonly cooldownUntil: string | null;
  readonly lastAgentId: string | null;
  readonly lastStatus: string | null;
  readonly lastError: string | null;
}

export interface ClubMemoryDreamDismissalScope {
  readonly scopeType: "owner" | "agent";
  readonly scopeId: string;
}

export interface ClubMemoryDreamDismissalRow {
  readonly scopeType: "owner" | "agent";
  readonly scopeId: string;
  readonly topicFingerprint: string;
  readonly summary: string;
  readonly dismissedAt: string;
}

export function normalizeDreamTopicFingerprint(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 96);
}

export function computeDreamCooldownUntil(
  consecutiveDeclines: number,
  nowMs: number,
): string | null {
  if (consecutiveDeclines <= 0) return null;
  const days =
    DREAM_COOLDOWN_DAYS[Math.min(consecutiveDeclines, DREAM_COOLDOWN_DAYS.length) - 1] ?? 14;
  return DateTime.formatIso(DateTime.makeUnsafe(nowMs + days * 24 * 60 * 60 * 1000));
}

export class ClubMemoryDreamStore extends Context.Service<
  ClubMemoryDreamStore,
  {
    readonly readState: (ownerScopeId: string) => Effect.Effect<ClubMemoryDreamStateRow>;
    readonly recordRunResult: (input: {
      readonly ownerScopeId: string;
      readonly lastDreamAt?: string | null | undefined;
      readonly lastAttemptAt?: string | null | undefined;
      readonly lastScannedMessageAt?: string | null | undefined;
      readonly lastAgentId?: string | null | undefined;
      readonly lastStatus: string;
      readonly lastError?: string | null | undefined;
    }) => Effect.Effect<void>;
    readonly recordFeedback: (input: {
      readonly ownerScopeId: string;
      readonly scopeType: "owner" | "agent";
      readonly scopeId: string;
      readonly decision: "confirm" | "decline";
      readonly topicFingerprint: string;
      readonly summary: string;
      readonly nowIso: string;
      readonly nowMs: number;
    }) => Effect.Effect<void>;
    readonly listDismissals: (
      ownerScopeId: string,
      options?: {
        readonly scopes?: ReadonlyArray<ClubMemoryDreamDismissalScope>;
        readonly limit?: number;
      },
    ) => Effect.Effect<ReadonlyArray<ClubMemoryDreamDismissalRow>>;
    readonly isDismissed: (input: {
      readonly ownerScopeId: string;
      readonly scopeType: "owner" | "agent";
      readonly scopeId: string;
      readonly topicFingerprint: string;
    }) => Effect.Effect<boolean>;
  }
>()("t3/club/ClubMemoryDreamStore") {}

const emptyState = (ownerScopeId: string): ClubMemoryDreamStateRow => ({
  ownerScopeId,
  lastDreamAt: null,
  lastAttemptAt: null,
  lastScannedMessageAt: null,
  consecutiveDeclines: 0,
  cooldownUntil: null,
  lastAgentId: null,
  lastStatus: null,
  lastError: null,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const readState: ClubMemoryDreamStore["Service"]["readState"] = Effect.fn(
    "ClubMemoryDreamStore.readState",
  )(function* (ownerScopeId) {
    const [row] = yield* sql<ClubMemoryDreamStateRow>`
      SELECT
        owner_scope_id AS ownerScopeId,
        last_dream_at AS lastDreamAt,
        last_attempt_at AS lastAttemptAt,
        last_scanned_message_at AS lastScannedMessageAt,
        consecutive_declines AS consecutiveDeclines,
        cooldown_until AS cooldownUntil,
        last_agent_id AS lastAgentId,
        last_status AS lastStatus,
        last_error AS lastError
      FROM club_memory_dream_state
      WHERE owner_scope_id = ${ownerScopeId}
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ClubMemoryDreamStateRow>));
    return row ?? emptyState(ownerScopeId);
  });

  const recordRunResult: ClubMemoryDreamStore["Service"]["recordRunResult"] = Effect.fn(
    "ClubMemoryDreamStore.recordRunResult",
  )(function* (input) {
    const current = yield* readState(input.ownerScopeId);
    const nextDreamAt = input.lastDreamAt !== undefined ? input.lastDreamAt : current.lastDreamAt;
    const nextAttemptAt =
      input.lastAttemptAt !== undefined ? input.lastAttemptAt : current.lastAttemptAt;
    const nextScannedAt =
      input.lastScannedMessageAt !== undefined
        ? input.lastScannedMessageAt
        : current.lastScannedMessageAt;
    const nextAgentId = input.lastAgentId !== undefined ? input.lastAgentId : current.lastAgentId;
    const nextError = input.lastError !== undefined ? input.lastError : null;
    yield* sql`
      INSERT INTO club_memory_dream_state (
        owner_scope_id, last_dream_at, last_attempt_at, last_scanned_message_at,
        consecutive_declines, cooldown_until, last_agent_id, last_status, last_error
      ) VALUES (
        ${input.ownerScopeId}, ${nextDreamAt}, ${nextAttemptAt}, ${nextScannedAt},
        ${current.consecutiveDeclines}, ${current.cooldownUntil},
        ${nextAgentId}, ${input.lastStatus}, ${nextError}
      )
      ON CONFLICT (owner_scope_id) DO UPDATE SET
        last_dream_at = excluded.last_dream_at,
        last_attempt_at = excluded.last_attempt_at,
        last_scanned_message_at = excluded.last_scanned_message_at,
        last_agent_id = excluded.last_agent_id,
        last_status = excluded.last_status,
        last_error = excluded.last_error
    `.pipe(Effect.ignore);
  });

  const recordFeedback: ClubMemoryDreamStore["Service"]["recordFeedback"] = Effect.fn(
    "ClubMemoryDreamStore.recordFeedback",
  )(function* (input) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readState(input.ownerScopeId);
          const nextDeclines = input.decision === "confirm" ? 0 : current.consecutiveDeclines + 1;
          const nextCooldown =
            input.decision === "confirm"
              ? null
              : computeDreamCooldownUntil(nextDeclines, input.nowMs);
          yield* sql`
            INSERT INTO club_memory_dream_state (
              owner_scope_id, last_dream_at, last_attempt_at, last_scanned_message_at,
              consecutive_declines, cooldown_until, last_agent_id, last_status, last_error
            ) VALUES (
              ${input.ownerScopeId}, ${current.lastDreamAt}, ${current.lastAttemptAt},
              ${current.lastScannedMessageAt}, ${nextDeclines}, ${nextCooldown},
              ${current.lastAgentId}, ${current.lastStatus}, ${current.lastError}
            )
            ON CONFLICT (owner_scope_id) DO UPDATE SET
              consecutive_declines = excluded.consecutive_declines,
              cooldown_until = excluded.cooldown_until
          `;
          if (input.decision === "decline") {
            const fingerprint =
              normalizeDreamTopicFingerprint(input.topicFingerprint) ||
              normalizeDreamTopicFingerprint(input.summary) ||
              "dismissed";
            yield* sql`
              INSERT INTO club_memory_dream_dismissals (
                owner_scope_id, scope_type, scope_id, topic_fingerprint, summary, dismissed_at
              ) VALUES (
                ${input.ownerScopeId}, ${input.scopeType}, ${input.scopeId},
                ${fingerprint}, ${input.summary}, ${input.nowIso}
              )
              ON CONFLICT (owner_scope_id, scope_type, scope_id, topic_fingerprint) DO UPDATE SET
                summary = excluded.summary,
                dismissed_at = excluded.dismissed_at
            `;
          }
        }),
      )
      .pipe(Effect.ignore);
  });

  const listDismissals: ClubMemoryDreamStore["Service"]["listDismissals"] = Effect.fn(
    "ClubMemoryDreamStore.listDismissals",
  )(function* (ownerScopeId, options) {
    const limit = options?.limit ?? 30;
    const scopes = options?.scopes;
    if (scopes !== undefined && scopes.length === 0) return [];
    const rows = yield* sql<ClubMemoryDreamDismissalRow>`
      SELECT
        scope_type AS scopeType,
        scope_id AS scopeId,
        topic_fingerprint AS topicFingerprint,
        summary,
        dismissed_at AS dismissedAt
      FROM club_memory_dream_dismissals
      WHERE owner_scope_id = ${ownerScopeId}
      ORDER BY dismissed_at DESC
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ClubMemoryDreamDismissalRow>));
    const filtered =
      scopes === undefined
        ? rows
        : rows.filter((row) =>
            scopes.some(
              (scope) => scope.scopeType === row.scopeType && scope.scopeId === row.scopeId,
            ),
          );
    return filtered.slice(0, limit);
  });

  const isDismissed: ClubMemoryDreamStore["Service"]["isDismissed"] = Effect.fn(
    "ClubMemoryDreamStore.isDismissed",
  )(function* (input) {
    const [row] = yield* sql<{ readonly hit: number }>`
      SELECT 1 AS hit
      FROM club_memory_dream_dismissals
      WHERE owner_scope_id = ${input.ownerScopeId}
        AND scope_type = ${input.scopeType}
        AND scope_id = ${input.scopeId}
        AND topic_fingerprint = ${input.topicFingerprint}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly hit: number }>));
    return row !== undefined;
  });

  return ClubMemoryDreamStore.of({
    readState,
    recordRunResult,
    recordFeedback,
    listDismissals,
    isDismissed,
  });
});

export const layer = Layer.effect(ClubMemoryDreamStore, make);
