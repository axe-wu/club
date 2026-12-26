import {
  applyClubMemoryEdit,
  type ClubMemory,
  type ClubMemoryEdit,
  ClubMemoryError,
  type ClubMemoryPutInput,
  type ClubMemoryScope,
  type CommandId,
  CLUB_PRIVATE_MEMORY_MAX_BYTES,
  CLUB_ROOM_MEMORY_MAX_BYTES,
  EMPTY_CLUB_MEMORY,
  type HubCreateRoomMemoryRequestInput,
  type HubOwnerMemoryPutInput,
  type HubRoomMemoryRequest,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Settings from "../serverSettings.ts";

export const ClubMemoryDispatch = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly ownerScopeId?: string;
    }
  | undefined
>("t3/club/ClubMemoryDispatch", { defaultValue: () => undefined });

export const LOCAL_CLUB_OWNER = "local";

export interface ClubMemoryHub {
  readonly ownerUserId: string;
  readonly ownerSession?: string;
  readonly staticToken?: boolean;
  readonly putOwner: (input: HubOwnerMemoryPutInput) => Effect.Effect<ClubMemory, ClubMemoryError>;
  readonly getNotebook: (roomId: string) => Effect.Effect<ClubMemory, ClubMemoryError>;
  readonly proposeNotebook: (
    sourceRoomId: string,
    input: HubCreateRoomMemoryRequestInput,
  ) => Effect.Effect<HubRoomMemoryRequest, ClubMemoryError>;
  readonly listNotebookRequests?: (
    sourceRoomId: string,
  ) => Effect.Effect<ReadonlyArray<HubRoomMemoryRequest>, ClubMemoryError>;
}

export type ClubMemoryDelivery = {
  readonly sections: Readonly<Record<string, string>>;
  readonly ownerScopeId: string | null;
};

export const CLUB_MEMORY_CONFLICT = "找不到唯一的原文，请重新读取记忆后再提议";

export class ClubMemories extends Context.Service<
  ClubMemories,
  {
    readonly agent: (agentId: string) => Effect.Effect<ClubMemory, ClubMemoryError>;
    readonly putAgent: (
      agentId: string,
      input: ClubMemoryPutInput,
    ) => Effect.Effect<ClubMemory, ClubMemoryError>;
    readonly ownerScope: () => string | undefined;
    readonly ownerScopeForSession: (
      ownerSession: string,
    ) => Effect.Effect<string | undefined, ClubMemoryError>;
    readonly read: (
      scope: ClubMemoryScope,
      scopeId: string,
    ) => Effect.Effect<ClubMemory, ClubMemoryError>;
    readonly save: (
      scope: "agent" | "owner",
      scopeId: string,
      edit: ClubMemoryEdit,
      operationId: string,
    ) => Effect.Effect<ClubMemory, ClubMemoryError>;
    readonly bindHub: (hub: ClubMemoryHub) => void;
    readonly suspendHub: () => void;
    readonly clearHub: () => void;
    readonly syncOwner: (
      ownerUserId: string,
      memory: ClubMemory,
    ) => Effect.Effect<void, ClubMemoryError>;
    readonly hasNotebook: (roomId: string) => boolean;
    readonly revokeNotebook: (roomId: string) => void;
    readonly syncNotebook: (
      roomId: string,
      memory: ClubMemory,
    ) => Effect.Effect<void, ClubMemoryError>;
    readonly fetchNotebook: (roomId: string) => Effect.Effect<ClubMemory, ClubMemoryError>;
    readonly proposeNotebook: (
      sourceRoomId: string,
      input: HubCreateRoomMemoryRequestInput,
    ) => Effect.Effect<HubRoomMemoryRequest, ClubMemoryError>;
    readonly listNotebookRequests: (
      sourceRoomId: string,
    ) => Effect.Effect<ReadonlyArray<HubRoomMemoryRequest>, ClubMemoryError>;
    readonly readDelivery: (
      threadId: string,
      nativeId: string,
    ) => Effect.Effect<ClubMemoryDelivery, ClubMemoryError>;
    readonly writeDelivery: (
      threadId: string,
      nativeId: string,
      delivery: ClubMemoryDelivery,
    ) => Effect.Effect<void, ClubMemoryError>;
    readonly clearDelivery: (threadId: string) => Effect.Effect<void, ClubMemoryError>;
    readonly latestCompletedCompaction: (
      threadId: string,
      providerThreadId: string,
    ) => Effect.Effect<string | null, ClubMemoryError>;
  }
>()("t3/club/ClubMemories") {}

const SectionsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const parseSections = Schema.decodeUnknownEffect(SectionsJson);
const serializeSections = Schema.encodeEffect(SectionsJson);
const isClubMemoryError = Schema.is(ClubMemoryError);

const unavailable = () =>
  new ClubMemoryError({
    code: "unavailable",
    message: "暂时无法读取或保存记忆，请稍后重试",
  });
const forbidden = () => new ClubMemoryError({ code: "forbidden", message: "无权访问这份记忆" });
const conflict = () => new ClubMemoryError({ code: "conflict", message: CLUB_MEMORY_CONFLICT });

const validateMemory = (scope: ClubMemoryScope, content: string) => {
  const limit = scope === "room" ? CLUB_ROOM_MEMORY_MAX_BYTES : CLUB_PRIVATE_MEMORY_MAX_BYTES;
  return Buffer.byteLength(content) > limit || content.includes("\0")
    ? Effect.fail(
        new ClubMemoryError({ code: "invalid_request", message: "记忆过长或包含无效字符" }),
      )
    : Effect.void;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* Settings.ServerSettingsService;
  const hubUrl = yield* Config.String("CLUB_HUB_URL").pipe(Config.withDefault(""));
  const locks = yield* KeyedLock.make<string>();
  let hub: ClubMemoryHub | undefined;
  const authorizedNotebooks = new Set<string>();
  let mirror: Pick<ClubMemoryHub, "ownerUserId" | "ownerSession" | "staticToken"> | undefined;

  const ownerScope = (ownerSession?: string) => {
    if (!hubUrl && !mirror) return LOCAL_CLUB_OWNER;
    if (
      !mirror ||
      (ownerSession !== undefined && !mirror.staticToken && mirror.ownerSession !== ownerSession)
    )
      return;
    return `hub:${hubUrl}:${mirror.ownerUserId}`;
  };
  const ownerScopeForSession = Effect.fn("ClubMemories.ownerScopeForSession")(function* (
    ownerSession: string,
  ) {
    if (mirror || !hubUrl) return ownerScope(ownerSession);
    const [row] = yield* sql<{ ownerUserId: string }>`
      SELECT owner_user_id AS ownerUserId FROM club_owner_memory_binding
      WHERE hub_url = ${hubUrl} AND owner_session = ${ownerSession}
    `.pipe(Effect.mapError(unavailable));
    if (row && !mirror) mirror = { ...row, ownerSession };
    return ownerScope(ownerSession);
  });
  const notebookKey = (roomId: string) => `${hubUrl}:${roomId}`;

  const read = Effect.fn("ClubMemories.read")(function* (scope: ClubMemoryScope, scopeId: string) {
    const key = scope === "room" ? notebookKey(scopeId) : scopeId;
    const [row] = yield* sql<ClubMemory>`
      SELECT content, version, updated_at AS updatedAt, updated_by AS updatedBy FROM club_memories
      WHERE scope_type = ${scope} AND scope_id = ${key}
    `;
    return row ?? EMPTY_CLUB_MEMORY;
  }, Effect.mapError(unavailable));

  const requireAgent = (agentId: string) =>
    settings.getSettings.pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(({ clubAgents }) =>
        Object.hasOwn(clubAgents, agentId)
          ? Effect.void
          : Effect.fail(new ClubMemoryError({ code: "not_found", message: "找不到该 Agent" })),
      ),
    );

  const writeLocal = Effect.fn("ClubMemories.writeLocal")(function* (
    scope: "agent" | "owner",
    scopeId: string,
    input: ClubMemoryPutInput,
  ) {
    yield* validateMemory(scope, input.content);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const updatedBy = LOCAL_CLUB_OWNER;
    const [row] = yield* (
      input.expectedVersion === 0
        ? sql<ClubMemory>`
          INSERT INTO club_memories (scope_type, scope_id, content, version, updated_at, updated_by)
          VALUES (${scope}, ${scopeId}, ${input.content}, 1, ${updatedAt}, ${updatedBy})
          ON CONFLICT (scope_type, scope_id) DO NOTHING
          RETURNING content, version, updated_at AS updatedAt, updated_by AS updatedBy
        `
        : sql<ClubMemory>`
          UPDATE club_memories SET content = ${input.content}, version = version + 1,
            updated_at = ${updatedAt}, updated_by = ${updatedBy}
          WHERE scope_type = ${scope} AND scope_id = ${scopeId} AND version = ${input.expectedVersion}
          RETURNING content, version, updated_at AS updatedAt, updated_by AS updatedBy
        `
    ).pipe(Effect.mapError(unavailable));
    if (!row) {
      return yield* new ClubMemoryError({
        code: "conflict",
        message: "记忆已更新，请重新读取后再保存",
      });
    }
    return row;
  });

  const sync = Effect.fn("ClubMemories.sync")(function* (
    scope: "owner" | "room",
    scopeId: string,
    memory: ClubMemory,
  ) {
    yield* validateMemory(scope, memory.content);
    yield* sql`
      INSERT INTO club_memories (scope_type, scope_id, content, version, updated_at, updated_by)
      VALUES (${scope}, ${scopeId}, ${memory.content}, ${memory.version}, ${memory.updatedAt}, ${memory.updatedBy})
      ON CONFLICT (scope_type, scope_id) DO UPDATE SET
        content = excluded.content, version = excluded.version,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by
      WHERE excluded.version > club_memories.version
    `.pipe(Effect.mapError(unavailable));
  });

  const save = Effect.fn("ClubMemories.save")(
    function* (
      scope: "agent" | "owner",
      scopeId: string,
      edit: ClubMemoryEdit,
      operationId: string,
    ) {
      if (scope === "agent") yield* requireAgent(scopeId);
      if (scope === "owner" && ownerScope() !== scopeId) return yield* forbidden();
      const apply = (current: ClubMemory) => {
        const content = applyClubMemoryEdit(current.content, edit);
        return content === null ? Effect.fail(conflict()) : Effect.succeed(content);
      };
      if (scope === "owner" && scopeId !== LOCAL_CLUB_OWNER) {
        const connection = hub;
        if (!connection) return yield* unavailable();
        const memory = yield* connection.putOwner({ ...edit, operationId });
        if (ownerScope() === scopeId) yield* sync("owner", scopeId, memory);
        return memory;
      }
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* read(scope, scopeId);
            const [inserted] = yield* sql`
          INSERT INTO club_memory_operations (operation_id) VALUES (${operationId})
          ON CONFLICT DO NOTHING RETURNING operation_id
        `.pipe(Effect.mapError(unavailable));
            if (!inserted) return current;
            const content = yield* apply(current);
            if (content === current.content) return current;
            return yield* writeLocal(scope, scopeId, { content, expectedVersion: current.version });
          }),
        )
        .pipe(Effect.mapError((error) => (isClubMemoryError(error) ? error : unavailable())));
    },
    (effect, scope, scopeId) => locks.withLock(`${scope}:${scopeId}`, effect),
  );

  return ClubMemories.of({
    agent: Effect.fn("ClubMemories.agent")(function* (agentId) {
      yield* requireAgent(agentId);
      return yield* read("agent", agentId);
    }),
    putAgent: Effect.fn("ClubMemories.putAgent")(function* (agentId, input) {
      yield* requireAgent(agentId);
      return yield* locks.withLock(`agent:${agentId}`, writeLocal("agent", agentId, input));
    }),
    ownerScope,
    ownerScopeForSession,
    read,
    save,
    bindHub: (connection) => {
      hub = connection;
      mirror = {
        ownerUserId: connection.ownerUserId,
        ...(connection.ownerSession === undefined ? {} : { ownerSession: connection.ownerSession }),
        ...(connection.staticToken === undefined ? {} : { staticToken: connection.staticToken }),
      };
    },
    suspendHub: () => {
      hub = undefined;
      authorizedNotebooks.clear();
    },
    clearHub: () => {
      hub = undefined;
      mirror = undefined;
      authorizedNotebooks.clear();
    },
    syncOwner: Effect.fn("ClubMemories.syncOwner")(function* (ownerUserId, memory) {
      const key = ownerScope();
      if (mirror?.ownerUserId !== ownerUserId || key === undefined) return;
      const ownerSession = mirror.ownerSession;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sync("owner", key, memory);
            if (ownerSession !== undefined) {
              yield* sql`
            INSERT INTO club_owner_memory_binding (hub_url, owner_session, owner_user_id)
            VALUES (${hubUrl}, ${ownerSession}, ${ownerUserId})
            ON CONFLICT (hub_url) DO UPDATE SET owner_session = excluded.owner_session,
              owner_user_id = excluded.owner_user_id
            WHERE club_owner_memory_binding.owner_session <> excluded.owner_session
          `;
            }
          }),
        )
        .pipe(Effect.mapError(unavailable));
    }),
    hasNotebook: (roomId) => authorizedNotebooks.has(roomId),
    revokeNotebook: (roomId) => {
      authorizedNotebooks.delete(roomId);
    },
    syncNotebook: Effect.fn("ClubMemories.syncNotebook")((roomId, memory) =>
      sync("room", notebookKey(roomId), memory).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            authorizedNotebooks.add(roomId);
          }),
        ),
      ),
    ),
    fetchNotebook: Effect.fn("ClubMemories.fetchNotebook")(function* (roomId) {
      if (!hub) return yield* unavailable();
      const memory = yield* hub.getNotebook(roomId);
      yield* sync("room", notebookKey(roomId), memory);
      return memory;
    }),
    proposeNotebook: Effect.fn("ClubMemories.proposeNotebook")((roomId, input) =>
      hub ? hub.proposeNotebook(roomId, input) : Effect.fail(unavailable()),
    ),
    listNotebookRequests: Effect.fn("ClubMemories.listNotebookRequests")((roomId) =>
      hub?.listNotebookRequests ? hub.listNotebookRequests(roomId) : Effect.succeed([]),
    ),
    readDelivery: Effect.fn("ClubMemories.readDelivery")(function* (threadId, nativeId) {
      const [row] = yield* sql<{ sections: string; ownerScopeId: string | null }>`
        SELECT sections_json AS sections, owner_scope_id AS ownerScopeId FROM club_memory_deliveries
        WHERE provider_thread_id = ${threadId}
          AND (native_thread_id = ${nativeId} OR native_thread_id = '')
      `;
      if (!row) return { sections: {}, ownerScopeId: null };
      const sections = yield* parseSections(row.sections);
      return { sections, ownerScopeId: row.ownerScopeId };
    }, Effect.mapError(unavailable)),
    writeDelivery: Effect.fn("ClubMemories.writeDelivery")(function* (
      threadId,
      nativeId,
      delivery,
    ) {
      const sections = yield* serializeSections(delivery.sections);
      yield* sql`
        INSERT INTO club_memory_deliveries (provider_thread_id, native_thread_id, sections_json, owner_scope_id)
        VALUES (${threadId}, ${nativeId}, ${sections}, ${delivery.ownerScopeId})
        ON CONFLICT (provider_thread_id) DO UPDATE SET native_thread_id = excluded.native_thread_id,
          sections_json = excluded.sections_json, owner_scope_id = excluded.owner_scope_id
      `;
    }, Effect.mapError(unavailable)),
    clearDelivery: Effect.fn("ClubMemories.clearDelivery")(function* (threadId) {
      yield* sql`
        DELETE FROM club_memory_deliveries WHERE provider_thread_id = ${threadId}
      `;
    }, Effect.mapError(unavailable)),
    latestCompletedCompaction: Effect.fn("ClubMemories.latestCompletedCompaction")(
      function* (threadId, providerThreadId) {
        const [row] = yield* sql<{ turnItemId: string }>`
        SELECT turn_item_id AS turnItemId FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
          AND provider_thread_id = ${providerThreadId}
          AND type = 'compaction'
          AND status = 'completed'
        ORDER BY ordinal DESC, turn_item_id DESC
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ turnItemId: string }>));
        return row?.turnItemId ?? null;
      },
    ),
  });
});

export const layer = Layer.effect(ClubMemories, make);
