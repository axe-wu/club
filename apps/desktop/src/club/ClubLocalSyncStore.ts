// @effect-diagnostics nodeBuiltinImport:off -- 桌面同步缓存需要同步 SQLite 事务。
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";
import { hasUnreadClubMention } from "@t3tools/client-runtime/club-hub-mentions";
import {
  clubHubMessagePreviewText,
  type ClubHubPreviewLabels,
} from "@t3tools/client-runtime/club-hub-message-preview";
import {
  clubHubLocalMessagesEqual,
  clubHubMessageText,
} from "@t3tools/client-runtime/club-hub-messages";
import {
  buildClubHubRoomCursors,
  withInheritedTaskMembers,
} from "@t3tools/client-runtime/club-hub-sync";

import type {
  HubActors,
  HubRoomPrefs,
  HubAgent,
  HubAgentApproval,
  HubClientFrame,
  HubLocalApprovalSummary,
  HubLocalMessage,
  HubLocalRoomSummary,
  HubMessage,
  HubMessageReaction,
  HubToggleReactionResult,
  HubRoom,
  HubRoomDirectoryResult,
  HubRoomMember,
  HubRoomSnapshot,
  HubRoomSnapshotInput,
  HubSendMessageInput,
  HubServerFrame,
  HubUser,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";

type SyncDelta = Extract<HubServerFrame, { type: "sync.delta" }>;
type RoomUpdated = Extract<HubServerFrame, { type: "room.updated" }>;
type RoomJoined = Extract<HubServerFrame, { type: "room.joined" }>;
type MessageAck = Extract<HubServerFrame, { type: "msg.ack" }>;
type OutboxFrame = Extract<HubClientFrame, { type: "msg.send" | "room.read" }>;
type Actor = HubUser | HubAgent;
const json = <A>(value: unknown): A => JSON.parse(value as string) as A;

export function openClubLocalSyncStore(filename: string, userId: string) {
  const db = new NodeSqlite.DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS local_actors (
      kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT, status TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    );
    CREATE TABLE IF NOT EXISTS local_rooms (
      id TEXT PRIMARY KEY, data TEXT NOT NULL, last_seq INTEGER NOT NULL, last_read_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS local_room_members (
      room_id TEXT NOT NULL REFERENCES local_rooms(id), actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY (room_id, actor_kind, actor_id)
    );
    CREATE TABLE IF NOT EXISTS local_messages (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES local_rooms(id), seq INTEGER,
      sender_kind TEXT NOT NULL, sender_id TEXT NOT NULL, client_msg_id TEXT, data TEXT NOT NULL,
      UNIQUE (room_id, seq), UNIQUE (room_id, sender_kind, sender_id, client_msg_id)
    );
    CREATE TABLE IF NOT EXISTS local_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES local_rooms(id),
      client_msg_id TEXT, data TEXT NOT NULL, UNIQUE (room_id, client_msg_id)
    );
    CREATE TABLE IF NOT EXISTS local_room_prefs (
      room_id TEXT PRIMARY KEY, muted INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0
    );
  `);

  const transaction = <A>(work: () => A): A => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  if (db.prepare("PRAGMA user_version").get()?.user_version === 0) {
    transaction(() =>
      db.exec(`
      ALTER TABLE local_rooms ADD COLUMN earliest_seq INTEGER;
      ALTER TABLE local_rooms ADD COLUMN member_count INTEGER NOT NULL DEFAULT 0;
      UPDATE local_rooms SET
        earliest_seq = (SELECT MIN(seq) FROM local_messages WHERE room_id = local_rooms.id),
        member_count = (SELECT COUNT(*) FROM local_room_members WHERE room_id = local_rooms.id);
      CREATE INDEX local_member_preview ON local_room_members (room_id, actor_kind DESC, actor_id);
      CREATE INDEX local_member_actor ON local_room_members (actor_kind, actor_id, room_id);
      CREATE INDEX local_outbox_reads ON local_outbox (room_id, id) WHERE client_msg_id IS NULL;
      CREATE TABLE local_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), cursor TEXT NOT NULL);
      CREATE TRIGGER local_member_added AFTER INSERT ON local_room_members BEGIN
        UPDATE local_rooms SET member_count = member_count + 1 WHERE id = NEW.room_id;
      END;
      PRAGMA user_version = 1;
    `),
    );
  }

  if (db.prepare("PRAGMA user_version").get()?.user_version === 1) {
    transaction(() =>
      db.exec(`
      CREATE TABLE local_reactions (
        room_id TEXT NOT NULL REFERENCES local_rooms(id), message_seq INTEGER NOT NULL,
        actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, emoji TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (room_id, message_seq, actor_kind, actor_id, emoji)
      );
      CREATE TABLE local_approvals (
        room_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (room_id, id)
      );
      DELETE FROM local_metadata;
      PRAGMA user_version = 2;
    `),
    );
  }

  if (db.prepare("PRAGMA user_version").get()?.user_version === 2) {
    transaction(() =>
      db.exec(`
      CREATE INDEX local_approvals_owner ON local_approvals (json_extract(data, '$.ownerUserId'));
      PRAGMA user_version = 3;
    `),
    );
  }

  if (db.prepare("PRAGMA user_version").get()?.user_version === 3) {
    transaction(() => {
      const columns = db.prepare("PRAGMA table_info(local_rooms)").all() as Array<{
        readonly name?: string;
      }>;
      if (!columns.some((col) => col.name === "latest_self_mention_seq")) {
        db.exec(`
          ALTER TABLE local_rooms ADD COLUMN latest_self_mention_seq INTEGER NOT NULL DEFAULT 0;
        `);
      }
      const rows = db
        .prepare(`
          SELECT room_id, data FROM local_messages
          WHERE seq IS NOT NULL AND json_array_length(data, '$.mentions') > 0
        `)
        .all();
      const maxMentionByRoom = new Map<string, number>();
      for (const row of rows) {
        const message = json<HubLocalMessage>(row.data);
        if (message.seq === null) continue;
        if (!hasUnreadClubMention(userId, 0, [message])) continue;
        const roomId = row.room_id as string;
        const prev = maxMentionByRoom.get(roomId) ?? 0;
        if (message.seq > prev) maxMentionByRoom.set(roomId, message.seq);
      }
      const setMentionSeq = db.prepare(
        "UPDATE local_rooms SET latest_self_mention_seq = ? WHERE id = ?",
      );
      for (const [roomId, seq] of maxMentionByRoom) {
        setMentionSeq.run(seq, roomId);
      }
      db.exec("PRAGMA user_version = 4;");
    });
  }

  // 同步协议 4 起 Hub 不再下发他人在任务房的继承成员行，读取时用父群成员补全。
  // 清掉旧协议存下的继承行（父群里也有的其他用户），否则他们退群后会残留在任务房成员里。
  if (db.prepare("PRAGMA user_version").get()?.user_version === 4) {
    transaction(() => {
      db.prepare(`
        DELETE FROM local_room_members AS t
        WHERE t.actor_kind = 'user' AND t.actor_id != ? AND EXISTS (
          SELECT 1 FROM local_rooms r JOIN local_room_members p
            ON p.room_id = json_extract(r.data, '$.parentRoomId')
            AND p.actor_kind = 'user' AND p.actor_id = t.actor_id
          WHERE r.id = t.room_id AND json_extract(r.data, '$.kind') = 'task'
        )
      `).run(userId);
      db.exec(`
        UPDATE local_rooms SET
          member_count = (SELECT COUNT(*) FROM local_room_members WHERE room_id = local_rooms.id);
        PRAGMA user_version = 5;
      `);
    });
  }

  // v6：移除 local_approvals 对 local_rooms 的外键约束，支持接收方 Owner 缓存无群跨 Owner 外派/单轮审批，同时保留 owner 索引。
  if (db.prepare("PRAGMA user_version").get()?.user_version === 5) {
    transaction(() =>
      db.exec(`
      CREATE TABLE local_approvals_v6 (
        room_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (room_id, id)
      );
      INSERT INTO local_approvals_v6 (room_id, id, data)
        SELECT room_id, id, data FROM local_approvals;
      DROP TABLE local_approvals;
      ALTER TABLE local_approvals_v6 RENAME TO local_approvals;
      CREATE INDEX local_approvals_owner ON local_approvals (json_extract(data, '$.ownerUserId'));
      PRAGMA user_version = 6;
    `),
    );
  }

  const upsertActor = db.prepare(`
    INSERT INTO local_actors VALUES (?, ?, ?, ?)
    ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data,
      status = CASE WHEN excluded.kind = 'agent' THEN excluded.status ELSE local_actors.status END
  `);
  const upsertRoom = db.prepare(`
    INSERT INTO local_rooms (id, data, last_seq) VALUES (?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET data = excluded.data, last_seq = MAX(last_seq, excluded.last_seq)
  `);
  const upsertMember = db.prepare(`
    INSERT INTO local_room_members VALUES (?, ?, ?, ?)
    ON CONFLICT (room_id, actor_kind, actor_id) DO UPDATE SET data = excluded.data
  `);
  const upsertMessage = db.prepare(`
    INSERT INTO local_messages VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET id = excluded.id, seq = excluded.seq, data = excluded.data
  `);
  const updateMessageBounds = db.prepare(`
    UPDATE local_rooms SET last_seq = MAX(last_seq, ?),
      earliest_seq = CASE WHEN earliest_seq IS NULL OR earliest_seq - 1 = ?
        THEN ? ELSE earliest_seq END,
      latest_self_mention_seq = CASE WHEN ? = 1
        THEN MAX(latest_self_mention_seq, ?) ELSE latest_self_mention_seq END
    WHERE id = ?
  `);
  const updateRead = db.prepare(
    "UPDATE local_rooms SET last_read_seq = ? WHERE id = ? AND last_read_seq < ?",
  );
  const deleteSatisfiedReads = db.prepare(`
    DELETE FROM local_outbox
    WHERE room_id = ? AND client_msg_id IS NULL
      AND CAST(json_extract(data, '$.lastReadSeq') AS INTEGER) <= ?
  `);
  const deleteSend = db.prepare("DELETE FROM local_outbox WHERE room_id = ? AND client_msg_id = ?");
  const findSend = db.prepare(`
    SELECT data FROM local_messages WHERE room_id = ? AND sender_kind = 'user' AND sender_id = ? AND client_msg_id = ?
  `);
  const findRoom = db.prepare("SELECT * FROM local_rooms WHERE id = ?");
  const findMessageById = db.prepare("SELECT data FROM local_messages WHERE id = ?");
  const insertOutbox = db.prepare(
    "INSERT INTO local_outbox (room_id, client_msg_id, data) VALUES (?, ?, ?)",
  );

  const writeRoom = (room: HubRoom) => upsertRoom.run(room.id, JSON.stringify(room), room.lastSeq);
  const findFloor = db.prepare(
    "SELECT json_extract(data, '$.visibleFromSeq') AS floor FROM local_room_members WHERE room_id=? AND actor_kind='user' AND actor_id=?",
  );
  const historyStart = (roomId: string) =>
    Math.max(1, Number(findFloor.get(roomId, userId)?.floor ?? 1));
  const writeMember = (member: HubRoomMember) => {
    if (member.actorKind === "user" && member.actorId === userId) {
      const floor = historyStart(member.roomId);
      if ((member.visibleFromSeq ?? 1) < floor) return;
      if (member.visibleFromSeq && member.visibleFromSeq > floor) {
        // A removal and rejoin may be coalesced into one delta. Drop stale committed history only.
        db.prepare("DELETE FROM local_messages WHERE room_id=? AND seq < ?").run(
          member.roomId,
          member.visibleFromSeq,
        );
        db.prepare("DELETE FROM local_reactions WHERE room_id=? AND message_seq < ?").run(
          member.roomId,
          member.visibleFromSeq,
        );
        db.prepare(
          "DELETE FROM local_approvals WHERE room_id=? AND json_extract(data,'$.requestSeq') < ?",
        ).run(member.roomId, member.visibleFromSeq);
        db.prepare(
          "UPDATE local_rooms SET earliest_seq=(SELECT MIN(seq) FROM local_messages WHERE room_id=?) WHERE id=?",
        ).run(member.roomId, member.roomId);
      }
    }
    upsertMember.run(member.roomId, member.actorKind, member.actorId, JSON.stringify(member));
    if (member.actorKind === "user" && member.actorId === userId) {
      updateRead.run(member.lastReadSeq, member.roomId, member.lastReadSeq);
      deleteSatisfiedReads.run(member.roomId, member.lastReadSeq);
    }
  };
  const writeMessage = (message: HubLocalMessage) =>
    upsertMessage.run(
      message.id,
      message.roomId,
      message.seq,
      message.senderKind,
      message.senderId,
      message.clientMsgId,
      JSON.stringify(message),
    );
  const commitMessage = (message: HubMessage): HubLocalMessage => {
    const local = { ...message, state: "committed" } as const;
    if (message.seq < historyStart(message.roomId)) return local;
    writeMessage(local);
    const mentionsSelf =
      !(message.senderKind === "user" && message.senderId === userId) &&
      message.mentions.some(
        (mention) => mention.actorKind === "user" && mention.actorId === userId,
      );
    updateMessageBounds.run(
      message.seq,
      message.seq,
      message.seq,
      mentionsSelf ? 1 : 0,
      message.seq,
      message.roomId,
    );
    if (message.senderKind === "agent") {
      const row = findRoom.get(message.roomId);
      if (row) {
        const room = readRoom(row);
        if (message.seq >= room.lastSeq && room.activeAgentIds?.includes(message.senderId)) {
          writeRoom({
            ...room,
            activeAgentIds: room.activeAgentIds.filter((id) => id !== message.senderId),
          });
        }
      }
    }
    if (message.senderKind === "user" && message.senderId === userId && message.clientMsgId) {
      deleteSend.run(message.roomId, message.clientMsgId);
    }
    return local;
  };
  const saveOutbox = (frame: OutboxFrame) =>
    insertOutbox.run(
      frame.roomId,
      frame.type === "msg.send" ? frame.clientMsgId : null,
      JSON.stringify(frame),
    );

  const members = db.prepare(`
    SELECT m.data, a.data AS actor, a.status, r.last_read_seq
    FROM local_room_members m JOIN local_rooms r ON r.id = m.room_id
    LEFT JOIN local_actors a ON a.kind = m.actor_kind AND a.id = m.actor_id
    WHERE m.room_id = ? ORDER BY m.actor_kind DESC, m.actor_id
  `);
  const readMemberRows = (roomId: string): HubRoomSnapshot["members"] =>
    members.all(roomId).map((row) => {
      const member = json<HubRoomMember>(row.data);
      const actor = row.actor === null ? null : json<Actor>(row.actor);
      return {
        ...member,
        lastReadSeq:
          member.actorKind === "user" && member.actorId === userId
            ? (row.last_read_seq as number)
            : member.lastReadSeq,
        actor:
          actor && "status" in actor
            ? { ...actor, status: row.status as HubAgent["status"] }
            : actor,
      };
    });
  // 任务房成员 = 直属成员 + 父群用户成员（协议 4 不再下发继承行）。
  const readMembers = (roomId: string, room?: HubRoom): HubRoomSnapshot["members"] => {
    const own = readMemberRows(roomId);
    if (!room) {
      const row = findRoom.get(roomId);
      if (!row) return own;
      room = readRoom(row);
    }
    if (room.kind !== "task" || !room.parentRoomId) return own;
    const parent = readMemberRows(room.parentRoomId).filter(
      (member) => member.actorKind === "user",
    );
    if (parent.length === 0) return own;
    const actors = new Map(parent.map((member) => [member.actorId, member.actor]));
    const merged = withInheritedTaskMembers(room, own, parent);
    if (merged === own) return own;
    return merged
      .map((member) =>
        "actor" in member
          ? (member as HubRoomSnapshot["members"][number])
          : { ...member, actor: actors.get(member.actorId) ?? null },
      )
      .toSorted(
        (a, b) => b.actorKind.localeCompare(a.actorKind) || a.actorId.localeCompare(b.actorId),
      );
  };
  const readRoom = (row: NonNullable<ReturnType<typeof findRoom.get>>): HubRoom => {
    const room = json<HubRoom>(row.data);
    return { ...room, sourceSeq: room.sourceSeq ?? null, lastSeq: row.last_seq as number };
  };

  const writeActor = (actor: Actor) => {
    const agent = "status" in actor;
    upsertActor.run(
      agent ? "agent" : "user",
      actor.id,
      JSON.stringify(actor),
      agent ? actor.status : "offline",
    );
  };
  const writeActors = ({ users, agents }: SyncDelta["actors"]) => {
    for (const user of users) writeActor(user);
    for (const agent of agents) writeActor(agent);
  };
  const findActorByKey = db.prepare(
    "SELECT data, status FROM local_actors WHERE kind = ? AND id = ?",
  );
  const readActor = (kind: "user" | "agent", id: string): Actor | null => {
    const row = findActorByKey.get(kind, id);
    if (!row || row.data === null) return null;
    const actor = json<Actor>(row.data);
    return kind === "agent" && "status" in actor
      ? { ...actor, status: (row.status as HubAgent["status"]) ?? actor.status }
      : actor;
  };
  const readSnapshotActors = (
    members: HubRoomSnapshot["members"],
    messages: ReadonlyArray<HubLocalMessage>,
    reactions: ReadonlyArray<HubMessageReaction>,
    approvals: ReadonlyArray<HubAgentApproval>,
  ): HubActors | undefined => {
    const memberKeys = new Set(members.map((member) => `${member.actorKind}:${member.actorId}`));
    const userIds = new Set<string>();
    const agentIds = new Set<string>();
    const collect = (kind: "user" | "agent" | "system", id: string) => {
      if (kind === "system" || memberKeys.has(`${kind}:${id}`)) return;
      if (kind === "user") userIds.add(id);
      else agentIds.add(id);
    };
    for (const message of messages) {
      collect(message.senderKind, message.senderId);
      for (const mention of message.mentions) collect(mention.actorKind, mention.actorId);
    }
    for (const reaction of reactions) collect(reaction.actorKind, reaction.actorId);
    for (const approval of approvals) {
      collect("user", approval.requesterUserId);
      collect("user", approval.ownerUserId);
      collect("agent", approval.agentId);
    }
    if (userIds.size === 0 && agentIds.size === 0) return undefined;
    const users: HubUser[] = [];
    const agents: HubAgent[] = [];
    for (const id of userIds) {
      const actor = readActor("user", id);
      if (actor && !("status" in actor)) users.push(actor);
    }
    for (const id of agentIds) {
      const actor = readActor("agent", id);
      if (actor && "status" in actor) agents.push(actor);
    }
    return users.length > 0 || agents.length > 0 ? { users, agents } : undefined;
  };

  const upsertReaction = db.prepare(`
    INSERT INTO local_reactions VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET data = excluded.data
  `);
  const deleteReaction = db.prepare(`
    DELETE FROM local_reactions WHERE room_id = ? AND message_seq = ?
      AND actor_kind = ? AND actor_id = ? AND emoji = ?
  `);
  const deleteRoomReactions = db.prepare("DELETE FROM local_reactions WHERE room_id = ?");
  const writeReaction = (reaction: HubMessageReaction) =>
    upsertReaction.run(
      reaction.roomId,
      reaction.messageSeq,
      reaction.actorKind,
      reaction.actorId,
      reaction.emoji,
      JSON.stringify(reaction),
    );
  const upsertRoomPrefs = db.prepare(`
    INSERT INTO local_room_prefs (room_id, muted, hidden) VALUES (?, ?, ?)
    ON CONFLICT (room_id) DO UPDATE SET muted = excluded.muted, hidden = excluded.hidden
  `);
  const writeRoomPrefs = (prefs: HubRoomPrefs) =>
    upsertRoomPrefs.run(prefs.roomId, prefs.muted ? 1 : 0, prefs.hidden ? 1 : 0);
  const replaceReactions = (
    rooms: ReadonlyArray<HubRoom>,
    reactions: ReadonlyArray<HubMessageReaction>,
  ) => {
    for (const room of rooms) deleteRoomReactions.run(room.id);
    for (const reaction of reactions) writeReaction(reaction);
  };
  const upsertApproval = db.prepare(`
    INSERT INTO local_approvals VALUES (?, ?, ?)
    ON CONFLICT DO UPDATE SET data = excluded.data
  `);
  const writeApproval = (approval: HubAgentApproval) =>
    upsertApproval.run(approval.roomId, approval.id, JSON.stringify(approval));

  const inheritsTask = `(COALESCE(json_extract(pm.data,'$.visibleFromSeq'),0)=0 OR
    (json_extract(r.data,'$.createdAt') >= json_extract(pm.data,'$.joinedAt') AND
    (json_extract(r.data,'$.sourceSeq') IS NULL OR json_extract(r.data,'$.sourceSeq') >= json_extract(pm.data,'$.visibleFromSeq'))))`;
  const roomSummariesSql = (filtered: boolean) => `
    SELECT r.*, m.data AS message, json_extract(a.data, '$.name') AS sender_name,
      (SELECT json_extract(ag.data, '$.ownerUserId') FROM local_actors ag
       WHERE ag.kind = 'agent' AND ag.id = json_extract(r.data, '$.assigneeAgentId')) AS assignee_owner_user_id,
      (SELECT json_group_array(owner_id) FROM (
         SELECT DISTINCT json_extract(ag.data, '$.ownerUserId') AS owner_id
         FROM local_room_members rm
         LEFT JOIN local_actors ag ON ag.kind = 'agent' AND ag.id = rm.actor_id
         WHERE rm.room_id = r.id AND rm.actor_kind = 'agent'
         ORDER BY owner_id
       )) AS member_agent_owner_user_ids,
      CASE
        WHEN json_extract(r.data, '$.kind') = 'group' AND r.member_count > 9 THEN (
          SELECT json_group_array(name) FROM (
            SELECT DISTINCT json_extract(ma.data, '$.name') AS name
            FROM local_room_members rm
            JOIN local_actors ma ON ma.kind = rm.actor_kind AND ma.id = rm.actor_id
            WHERE rm.room_id = r.id
              AND NOT (rm.actor_kind = 'user' AND rm.actor_id = ?)
              AND json_extract(ma.data, '$.name') IS NOT NULL
              AND json_extract(ma.data, '$.name') != ''
            ORDER BY name
          )
        )
        ELSE NULL
      END AS group_member_names,
      (SELECT json_group_array(json_object(
         'actorKind', preview.actor_kind, 'actorId', preview.actor_id,
         'name', json_extract(p.data, '$.name'), 'avatarUrl', json_extract(p.data, '$.avatarUrl'),
         'ownerName', CASE
           WHEN preview.actor_kind = 'agent' THEN json_extract(owner_actor.data, '$.name')
           ELSE NULL
         END
       ))
       FROM (
         SELECT actor_kind, actor_id FROM (
           SELECT actor_kind, actor_id FROM local_room_members WHERE room_id = r.id
           UNION
           SELECT 'user' AS actor_kind, json_extract(r.data, '$.ownerUserId') AS actor_id
           WHERE json_extract(r.data, '$.kind') = 'task'
             AND json_extract(r.data, '$.ownerUserId') IS NOT NULL
           UNION
           SELECT 'user' AS actor_kind, pm.actor_id FROM local_room_members pm
           WHERE json_extract(r.data, '$.kind') = 'task'
             AND pm.room_id = json_extract(r.data, '$.parentRoomId') AND pm.actor_kind = 'user' AND ${inheritsTask}
         )
         ORDER BY
           CASE
             WHEN json_extract(r.data, '$.kind') = 'task' THEN
               CASE
                 WHEN actor_kind = 'user' AND actor_id = json_extract(r.data, '$.ownerUserId') THEN 0
                 WHEN actor_kind = 'agent' AND actor_id = json_extract(r.data, '$.assigneeAgentId') THEN 1
                 WHEN actor_kind = 'agent' THEN 2
                 ELSE 3
               END
             ELSE 0
           END,
           actor_kind DESC,
           actor_id
         LIMIT 9
       ) preview
       LEFT JOIN local_actors p ON p.kind = preview.actor_kind AND p.id = preview.actor_id
       LEFT JOIN local_actors owner_actor
         ON preview.actor_kind = 'agent'
         AND owner_actor.kind = 'user'
         AND owner_actor.id = json_extract(p.data, '$.ownerUserId')
      ) AS previews,
      (SELECT COUNT(*) FROM local_room_members pm
       WHERE json_extract(r.data, '$.kind') = 'task'
         AND pm.room_id = json_extract(r.data, '$.parentRoomId') AND pm.actor_kind = 'user' AND ${inheritsTask}
         AND NOT EXISTS (
           SELECT 1 FROM local_room_members om
           WHERE om.room_id = r.id AND om.actor_kind = 'user' AND om.actor_id = pm.actor_id
         )) AS inherited_member_count,
      (SELECT muted FROM local_room_prefs WHERE room_id = r.id) AS pref_muted,
      (SELECT hidden FROM local_room_prefs WHERE room_id = r.id) AS pref_hidden
    FROM ${filtered ? "json_each(?) changed JOIN local_rooms r ON r.id = changed.value" : "local_rooms r"}
    LEFT JOIN local_messages m ON m.rowid = (
      SELECT rowid FROM local_messages WHERE rowid IN (
        (SELECT rowid FROM local_messages WHERE room_id = r.id AND seq IS NULL ORDER BY rowid DESC LIMIT 1),
        (SELECT rowid FROM local_messages WHERE room_id = r.id AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1)
      )
      ORDER BY json_extract(data, '$.createdAt') DESC, rowid DESC LIMIT 1
    )
    LEFT JOIN local_actors a ON a.kind = m.sender_kind AND a.id = m.sender_id
    ORDER BY COALESCE(json_extract(m.data, '$.createdAt'), json_extract(r.data, '$.updatedAt')) DESC, r.id
  `;
  const listAllRoomSummariesStmt = db.prepare(roomSummariesSql(false));
  const listFilteredRoomSummariesStmt = db.prepare(roomSummariesSql(true));

  const childTaskRoomsStmt = db.prepare(`
    SELECT id FROM local_rooms
    WHERE json_extract(data, '$.kind') = 'task'
      AND json_extract(data, '$.parentRoomId') IN (SELECT value FROM json_each(?))
  `);
  /** 这些群的任务房：群成员变化会改变其任务房的继承成员。 */
  const childTaskRoomIds = (roomIds: Iterable<string>): string[] => {
    const ids = [...new Set(roomIds)];
    if (ids.length === 0) return [];
    return childTaskRoomsStmt.all(JSON.stringify(ids)).map((row) => row.id as string);
  };

  return {
    close: () => db.close(),
    /**
     * 协议 3 起省略本地已追平的已结束任务房游标；`omitted` 里的房间若同步后 lastSeq 超过本地进度，
     * 调用方应带上游标再同步一次。没有元数据游标（首次或重置）时 Hub 会把省略的房间当新房间全量下发，故不省略。
     */
    getSyncHello() {
      const metadataCursor = (db.prepare("SELECT cursor FROM local_metadata WHERE id = 1").get()
        ?.cursor ?? null) as string | null;
      const rows = db
        .prepare(`
          SELECT r.id, r.last_seq, json_extract(r.data, '$.kind') AS kind,
            json_extract(r.data, '$.taskStatus') AS task_status,
            COALESCE((SELECT MAX(seq) FROM local_messages WHERE room_id = r.id),
              (SELECT json_extract(data,'$.visibleFromSeq')-1 FROM local_room_members WHERE room_id=r.id AND actor_kind='user' AND actor_id=? AND json_extract(data,'$.visibleFromSeq')>1)) AS seq
          FROM local_rooms r
        `)
        .all(userId);
      const tips = new Map(rows.map((row) => [row.id as string, (row.seq as number | null) ?? 0]));
      if (metadataCursor === null) {
        return {
          type: "sync.hello",
          metadataCursor,
          roomCursors: Object.fromEntries(
            rows.map((row) => [row.id as string, row.seq as number | null]),
          ),
          omitted: new Set<string>() as ReadonlySet<string>,
        } as const;
      }
      const { cursors, omitted } = buildClubHubRoomCursors(
        rows.map(
          (row) =>
            ({
              id: row.id as string,
              kind: row.kind as HubRoom["kind"],
              taskStatus: row.task_status as HubRoom["taskStatus"],
              lastSeq: row.last_seq as number,
            }) as HubRoom,
        ),
        (room) => tips.get(room.id) ?? 0,
      );
      return { type: "sync.hello", metadataCursor, roomCursors: cursors, omitted } as const;
    },
    /** 用于判断省略游标的房间同步后是否落后于 Hub，需要带游标再同步一次。 */
    localTipSeq(roomId: string): number {
      return (
        (db.prepare("SELECT MAX(seq) AS seq FROM local_messages WHERE room_id = ?").get(roomId)
          ?.seq as number | null) ?? historyStart(roomId) - 1
      );
    },
    childTaskRoomIds,
    applySyncDelta(delta: SyncDelta) {
      return transaction(() => {
        for (const room of delta.rooms) writeRoom(room);
        writeActors(delta.actors);
        for (const member of delta.members) writeMember(member);
        for (const removed of delta.removedMembers ?? []) {
          db.prepare(
            "DELETE FROM local_room_members WHERE room_id = ? AND actor_kind = ? AND actor_id = ?",
          ).run(removed.roomId, removed.actorKind, removed.actorId);
          db.prepare(
            "UPDATE local_rooms SET member_count = (SELECT COUNT(*) FROM local_room_members WHERE room_id = ?) WHERE id = ?",
          ).run(removed.roomId, removed.roomId);
        }
        for (const removedRoomId of delta.removedRoomIds ?? []) {
          db.prepare("DELETE FROM local_reactions WHERE room_id = ?").run(removedRoomId);
          db.prepare("DELETE FROM local_approvals WHERE room_id = ?").run(removedRoomId);
          db.prepare("DELETE FROM local_outbox WHERE room_id = ?").run(removedRoomId);
          db.prepare("DELETE FROM local_messages WHERE room_id = ?").run(removedRoomId);
          db.prepare("DELETE FROM local_room_members WHERE room_id = ?").run(removedRoomId);
          db.prepare("DELETE FROM local_room_prefs WHERE room_id = ?").run(removedRoomId);
          db.prepare("DELETE FROM local_rooms WHERE id = ?").run(removedRoomId);
        }
        for (const message of delta.messages) commitMessage(message);
        if (delta.reactions) replaceReactions(delta.rooms, delta.reactions);
        // 同步帧里的会话偏好是当前用户的整份设置，直接替换。
        if (delta.roomPrefs) {
          db.prepare("DELETE FROM local_room_prefs").run();
          for (const prefs of delta.roomPrefs) writeRoomPrefs(prefs);
        }
        for (const approval of delta.approvals ?? []) writeApproval(approval);
        db.prepare(`
          INSERT INTO local_metadata VALUES (1, ?)
          ON CONFLICT (id) DO UPDATE SET cursor = excluded.cursor
        `).run(delta.metadataCursor);
        const rooms = db
          .prepare(`
          SELECT DISTINCT m.room_id FROM json_each(?) a JOIN local_room_members m
            ON m.actor_kind = 'user' AND m.actor_id = a.value
          UNION
          SELECT DISTINCT m.room_id FROM json_each(?) a JOIN local_room_members m
            ON m.actor_kind = 'agent' AND m.actor_id = a.value
        `)
          .all(
            JSON.stringify(delta.actors.users.map(({ id }) => id)),
            JSON.stringify(delta.actors.agents.map(({ id }) => id)),
          );
        const memberRooms = [
          ...delta.members.map(({ roomId }) => roomId),
          ...(delta.removedMembers ?? []).map(({ roomId }) => roomId),
          ...rooms.map(({ room_id }) => room_id as string),
        ];
        return new Set([
          ...delta.rooms.map(({ id }) => id),
          ...memberRooms,
          ...childTaskRoomIds(memberRooms),
          ...(delta.removedRoomIds ?? []),
          ...delta.messages.map(({ roomId }) => roomId),
          ...(delta.approvals ?? []).map(({ roomId }) => roomId),
        ]);
      });
    },
    // Hub 会对每个实际失权的子任务单独发 room.left / removedRoomIds，不按 parentRoomId 递归清直属成员任务。
    removeRoom(roomId: string) {
      return transaction(() => {
        db.prepare("DELETE FROM local_reactions WHERE room_id = ?").run(roomId);
        db.prepare("DELETE FROM local_approvals WHERE room_id = ?").run(roomId);
        db.prepare("DELETE FROM local_outbox WHERE room_id = ?").run(roomId);
        db.prepare("DELETE FROM local_messages WHERE room_id = ?").run(roomId);
        db.prepare("DELETE FROM local_room_members WHERE room_id = ?").run(roomId);
        db.prepare("DELETE FROM local_room_prefs WHERE room_id = ?").run(roomId);
        db.prepare("DELETE FROM local_rooms WHERE id = ?").run(roomId);
        return [roomId];
      });
    },
    removeRoomMember(roomId: string, actorKind: HubRoomMember["actorKind"], actorId: string) {
      return transaction(() => {
        db.prepare(
          "DELETE FROM local_room_members WHERE room_id = ? AND actor_kind = ? AND actor_id = ?",
        ).run(roomId, actorKind, actorId);
        db.prepare(
          "UPDATE local_rooms SET member_count = (SELECT COUNT(*) FROM local_room_members WHERE room_id = ?) WHERE id = ?",
        ).run(roomId, roomId);
      });
    },
    applyIncomingMessage(message: HubMessage) {
      return transaction(() => commitMessage(message));
    },
    /**
     * 与本地已提交的同一条消息完全一致（如发送方 ack 后又收到同一条 msg.new）时不写库并返回 null，
     * 调用方据此跳过重复通知；否则写入并返回本地消息。
     */
    applyIncomingMessageIfChanged(message: HubMessage, actors?: HubActors): HubLocalMessage | null {
      const hasActors =
        actors !== undefined && (actors.users.length > 0 || actors.agents.length > 0);
      if (message.seq < historyStart(message.roomId)) return null;
      const row = findMessageById.get(message.id);
      if (row) {
        const local: HubLocalMessage = { ...message, state: "committed" };
        if (clubHubLocalMessagesEqual(json<HubLocalMessage>(row.data), local)) {
          if (hasActors) transaction(() => writeActors(actors));
          const roomRow = message.senderKind === "agent" ? findRoom.get(message.roomId) : undefined;
          const room = roomRow ? readRoom(roomRow) : undefined;
          if (
            !(
              room &&
              message.seq >= room.lastSeq &&
              room.activeAgentIds?.includes(message.senderId)
            )
          )
            return null;
        }
      }
      return transaction(() => {
        if (hasActors) writeActors(actors);
        return commitMessage(message);
      });
    },
    readMessageActors(
      message: Pick<HubLocalMessage, "senderKind" | "senderId">,
    ): HubActors | undefined {
      if (message.senderKind === "system") return undefined;
      const actor = readActor(message.senderKind, message.senderId);
      if (!actor) return undefined;
      return message.senderKind === "agent" && "status" in actor
        ? { users: [], agents: [actor] }
        : message.senderKind === "user" && !("status" in actor)
          ? { users: [actor], agents: [] }
          : undefined;
    },
    hasRoom: (roomId: string) => findRoom.get(roomId) !== undefined,
    isOwnedAgent(agentId: string): boolean | null {
      const row = db
        .prepare("SELECT data FROM local_actors WHERE kind = 'agent' AND id = ?")
        .get(agentId);
      if (!row || row.data === null) return null;
      const agent = json<HubAgent>(row.data);
      return agent.ownerUserId === userId;
    },
    listJoinedRooms(
      kind: "group" | "task" | "all" = "group",
      query?: string,
      limit = 50,
    ): HubRoom[] {
      const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
      const words = normalize(query?.trim() ?? "")
        .split(/\s+/u)
        .filter(Boolean);
      const kindSql =
        kind === "group"
          ? "json_extract(data, '$.kind') = 'group'"
          : kind === "task"
            ? "json_extract(data, '$.kind') = 'task'"
            : "json_extract(data, '$.kind') IN ('group', 'task')";
      const rows = db
        .prepare(`
          SELECT * FROM local_rooms
          WHERE ${kindSql}
          ORDER BY json_extract(data, '$.updatedAt') DESC, id
        `)
        .all();
      const matched: HubRoom[] = [];
      for (const row of rows) {
        const room = readRoom(row);
        if (words.length > 0) {
          const text = normalize(
            `${room.name ?? ""} ${room.description ?? ""} ${room.taskKey ?? ""} ${room.groupTaskSeq !== undefined && room.groupTaskSeq !== null && room.taskKey ? `${room.taskKey}-${room.groupTaskSeq}` : ""} ${room.taskNumber ?? ""}`,
          );
          const compactName = normalize(room.name ?? "").replace(/\s+/gu, "");
          if (!words.every((word) => text.includes(word) || compactName.includes(word))) continue;
        }
        matched.push(room);
        if (matched.length >= limit) break;
      }
      return matched;
    },
    listJoinedGroupRooms(query?: string, limit = 50): HubRoom[] {
      return this.listJoinedRooms("group", query, limit);
    },
    listLocalUsers(query?: string, limit = 100): HubUser[] {
      const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
      const rawQuery = query?.trim() ?? "";
      const words = normalize(rawQuery).split(/\s+/u).filter(Boolean);
      const rows = db
        .prepare(`
          SELECT a.data,
            MAX(CASE WHEN json_extract(r.data, '$.kind') = 'dm_human'
              THEN COALESCE(
                (SELECT MAX(json_extract(m.data, '$.createdAt')) FROM local_messages m WHERE m.room_id = r.id),
                json_extract(r.data, '$.updatedAt')
              ) END) AS dm_activity,
            MAX(json_extract(r.data, '$.updatedAt')) AS room_activity
          FROM local_actors a
          LEFT JOIN local_room_members rm ON rm.actor_kind = 'user' AND rm.actor_id = a.id
          LEFT JOIN local_rooms r ON r.id = rm.room_id
          WHERE a.kind = 'user' AND a.data IS NOT NULL
          GROUP BY a.id
          ORDER BY (dm_activity IS NOT NULL) DESC, dm_activity DESC, room_activity DESC,
            json_extract(a.data, '$.name') ASC, a.id ASC
        `)
        .all();
      const matched: HubUser[] = [];
      for (const row of rows) {
        const user = json<HubUser>(row.data);
        if (words.length > 0) {
          const text = normalize(
            `${user.name} ${user.account} ${user.memberId ?? ""} ${user.employeeCode ?? ""}`,
          );
          const compactName = normalize(user.name).replace(/\s+/gu, "");
          if (!words.every((word) => text.includes(word) || compactName.includes(word))) continue;
        }
        matched.push(user);
        if (matched.length >= limit) break;
      }
      return matched;
    },
    getRoomDirectory(roomId: string): typeof HubRoomDirectoryResult.Type | null {
      const row = findRoom.get(roomId);
      if (!row) return null;
      const room = readRoom(row);
      return {
        room,
        members: readMembers(roomId, room),
        joined: true,
      };
    },
    applyRoomDirectory(directory: typeof HubRoomDirectoryResult.Type) {
      if (!directory.joined) return;
      transaction(() => {
        writeRoom(directory.room);
        for (const member of directory.members) {
          if (member.actor) writeActor(member.actor);
          const { actor: _, ...roomMember } = member;
          writeMember(roomMember);
        }
      });
    },
    historyStart,
    earliestSyncedSeq: (roomId: string) => findRoom.get(roomId)?.earliest_seq as number | null,
    /**
     * 严格按连续 seq 证明本地已缓存目标窗口时返回 HubRoomMessagesResult；
     * 若房间未同步或窗口存在缺口则返回 null，由调用方回源 Hub 并写回本地。
     */
    readRoomMessages(
      roomId: string,
      beforeSeq: number,
      limit = 30,
    ): { readonly messages: HubMessage[]; readonly hasMore: boolean } | null {
      const row = findRoom.get(roomId);
      if (!row) return null;
      const upperBound = beforeSeq - 1;
      if (upperBound > Number(row.last_seq)) return null;
      const start = historyStart(roomId);
      if (upperBound < start) {
        return { messages: [], hasMore: false };
      }
      const expectedCount = Math.min(limit, upperBound - start + 1);
      const rows = db
        .prepare(
          "SELECT seq, data FROM local_messages WHERE room_id = ? AND seq IS NOT NULL AND seq <= ? ORDER BY seq DESC LIMIT ?",
        )
        .all(roomId, upperBound, expectedCount);
      if (rows.length !== expectedCount) return null;
      const newestSeq = Number(rows[0]!.seq);
      const oldestSeq = Number(rows[rows.length - 1]!.seq);
      if (newestSeq !== upperBound || oldestSeq !== upperBound - expectedCount + 1) {
        return null;
      }
      const messages: HubMessage[] = [];
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const {
          state: _state,
          error: _error,
          ...committed
        } = json<HubLocalMessage>(rows[index]!.data);
        if (committed.seq === null) return null;
        messages.push({ ...committed, seq: committed.seq });
      }
      return {
        messages,
        hasMore: oldestSeq > start,
      };
    },
    applyRoomHistory(messages: ReadonlyArray<HubMessage>, actors?: HubActors) {
      transaction(() => {
        if (actors && (actors.users.length > 0 || actors.agents.length > 0)) {
          writeActors(actors);
        }
        for (const message of messages.toReversed()) commitMessage(message);
      });
    },
    applyRoomUpdated(frame: RoomUpdated | RoomJoined) {
      transaction(() => {
        writeRoom(frame.room);
        writeActors(frame.actors);
        for (const member of frame.members) writeMember(member);
        if (frame.type === "room.joined") {
          for (const message of frame.messages) commitMessage(message);
          if (frame.reactions) replaceReactions([frame.room], frame.reactions);
          for (const approval of frame.approvals ?? []) writeApproval(approval);
        }
      });
    },
    applyReaction({ active, createdAt, ...reaction }: HubToggleReactionResult) {
      if (!findRoom.get(reaction.roomId)) return false;
      if (active && createdAt !== null) writeReaction({ ...reaction, createdAt });
      else if (!active)
        deleteReaction.run(
          reaction.roomId,
          reaction.messageSeq,
          reaction.actorKind,
          reaction.actorId,
          reaction.emoji,
        );
      return true;
    },
    applyApproval(approval: HubAgentApproval) {
      if (
        !findRoom.get(approval.roomId) &&
        approval.outreach === undefined &&
        approval.kind !== "direct_dm"
      )
        return false;
      writeApproval(approval);
      return true;
    },
    applyPresence(
      actorKind: HubRoomMember["actorKind"],
      actorId: string,
      status: HubAgent["status"],
    ) {
      db.prepare(`
        INSERT INTO local_actors (kind, id, status) VALUES (?, ?, ?)
        ON CONFLICT (kind, id) DO UPDATE SET status = excluded.status
      `).run(actorKind, actorId, status);
    },
    enqueueMessage(input: HubSendMessageInput): HubLocalMessage {
      return transaction(() => {
        const existing = findSend.get(input.roomId, userId, input.clientMsgId);
        if (existing) return json<HubLocalMessage>(existing.data);
        const message: HubLocalMessage = {
          ...input,
          id: NodeCrypto.randomUUID(),
          seq: null,
          senderKind: "user",
          senderId: userId,
          createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
          replyToSeq: input.replyToSeq ?? null,
          mentions: input.mentions ?? [],
          state: "pending",
        };
        writeMessage(message);
        saveOutbox({ ...input, type: "msg.send" });
        return message;
      });
    },
    retryMessage(roomId: string, clientMsgId: string): HubLocalMessage {
      return transaction(() => {
        const row = findSend.get(roomId, userId, clientMsgId);
        const target = row ? json<HubLocalMessage>(row.data) : null;
        if (!target || target.state !== "failed") {
          throw new Error(m(msg("Couldn't find the message to resend")));
        }
        const { error: _, ...previous } = target;
        const pending = { ...previous, state: "pending" } as const;
        writeMessage(pending);
        saveOutbox({
          type: "msg.send",
          roomId,
          clientMsgId,
          msgType: target.msgType,
          body: target.body,
          mentions: target.mentions,
          ...(target.replyToSeq === null ? {} : { replyToSeq: target.replyToSeq }),
        });
        return pending;
      });
    },
    discardMessage(roomId: string, clientMsgId: string) {
      transaction(() => {
        const row = findSend.get(roomId, userId, clientMsgId);
        const target = row ? json<HubLocalMessage>(row.data) : null;
        if (!target || target.state !== "failed") {
          throw new Error(m(msg("Couldn't find the failed message to delete")));
        }
        db.prepare(
          "DELETE FROM local_messages WHERE room_id = ? AND sender_kind = 'user' AND sender_id = ? AND client_msg_id = ?",
        ).run(roomId, userId, clientMsgId);
        deleteSend.run(roomId, clientMsgId);
      });
    },
    ackMessage(ack: MessageAck) {
      return transaction(() => {
        const row = findSend.get(ack.roomId, userId, ack.clientMsgId);
        if (!row) return;
        const { state, error: _error, ...message } = json<HubLocalMessage>(row.data);
        if (state === "committed") return;
        return commitMessage({
          ...message,
          id: ack.messageId,
          seq: ack.seq,
          createdAt: ack.createdAt,
        });
      });
    },
    failMessage(roomId: string, clientMsgId: string, error: string) {
      return transaction(() => {
        const row = findSend.get(roomId, userId, clientMsgId);
        if (!row) return;
        const message = json<HubLocalMessage>(row.data);
        if (message.state === "committed") return;
        const failed = { ...message, state: "failed", error } as const;
        writeMessage(failed);
        deleteSend.run(roomId, clientMsgId);
        return failed;
      });
    },
    enqueueRead(roomId: string, lastReadSeq: number, inFlightId?: number) {
      return transaction(() => {
        const room = findRoom.get(roomId);
        if (!room) throw new Error(m(msg("Couldn't find this conversation")));
        const seq = Math.min(lastReadSeq, room.last_seq as number);
        if (updateRead.run(seq, roomId, seq).changes === 0) return false;
        db.prepare(`
          DELETE FROM local_outbox WHERE room_id = ? AND client_msg_id IS NULL AND id != ?
        `).run(roomId, inFlightId ?? 0);
        saveOutbox({ type: "room.read", roomId, lastReadSeq: seq });
        return true;
      });
    },
    ackRead(roomId: string, seq: number, outboxId?: number) {
      transaction(() => {
        updateRead.run(seq, roomId, seq);
        if (outboxId !== undefined) {
          db.prepare("DELETE FROM local_outbox WHERE id = ?").run(outboxId);
        }
      });
    },
    coalesceReads() {
      db.exec(`
        DELETE FROM local_outbox AS old WHERE client_msg_id IS NULL AND EXISTS (
          SELECT 1 FROM local_outbox newer
          WHERE newer.room_id = old.room_id AND newer.client_msg_id IS NULL AND newer.id > old.id
        )
      `);
    },
    listOutbox(afterId: number, limit: number) {
      return db
        .prepare("SELECT id, data FROM local_outbox WHERE id > ? ORDER BY id LIMIT ?")
        .all(afterId, limit)
        .map((row) => ({ id: row.id as number, frame: json<OutboxFrame>(row.data) }));
    },
    applyRoomPrefs(prefs: HubRoomPrefs) {
      writeRoomPrefs(prefs);
    },
    removeOutbox(id: number) {
      db.prepare("DELETE FROM local_outbox WHERE id = ?").run(id);
    },
    listRoomSummaries(roomIds?: ReadonlyArray<string>): HubLocalRoomSummary[] {
      // Built per call: summaries are rebuilt on every change, so they pick up a language switch.
      const previewLabels: ClubHubPreviewLabels = {
        image: m(msg("[Image]")),
        attachment: (name) => m(msg("[Attachment] {name}", { name })),
      };
      const rows = roomIds
        ? listFilteredRoomSummariesStmt.all(userId, JSON.stringify(roomIds))
        : listAllRoomSummariesStmt.all(userId);
      return rows.map((row) => {
        const room = readRoom(row);
        const lastReadSeq = row.last_read_seq as number;
        const message = row.message === null ? null : json<HubLocalMessage>(row.message);
        const owners = json<Array<string | null>>(row.member_agent_owner_user_ids);
        const memberAgentOwnerUserIds =
          room.kind === "task" || (room.kind === "group" && !owners.includes(null))
            ? owners.filter((owner): owner is string => typeof owner === "string")
            : [];
        const memberNames =
          row.group_member_names === null ? [] : json<string[]>(row.group_member_names);
        return {
          ...room,
          lastReadSeq,
          unreadCount: Math.max(0, room.lastSeq - lastReadSeq),
          memberCount: (row.member_count as number) + (row.inherited_member_count as number),
          ...(typeof row.assignee_owner_user_id === "string"
            ? { assigneeOwnerUserId: row.assignee_owner_user_id }
            : {}),
          ...(memberAgentOwnerUserIds.length > 0 ? { memberAgentOwnerUserIds } : {}),
          ...(memberNames.length > 0 ? { memberNames } : {}),
          ...(row.pref_muted ? { muted: true } : {}),
          ...(row.pref_hidden ? { hidden: true } : {}),
          members: json<HubLocalRoomSummary["members"]>(row.previews),
          hasUnreadMention: (row.latest_self_mention_seq as number) > lastReadSeq,
          lastMessage: message && {
            text: clubHubMessagePreviewText(message, previewLabels),
            senderName:
              (row.sender_name as string | null) ??
              (message.senderKind === "system"
                ? m(msg("System", { $context: "sender name of system messages" }))
                : m(msg("Unknown member"))),
            createdAt: message.createdAt,
          },
        };
      });
    },
    getRoomSnapshot({
      roomId,
      beforeSeq,
      limit = 50,
    }: HubRoomSnapshotInput): HubRoomSnapshot | null {
      const row = findRoom.get(roomId);
      if (!row) return null;
      const committed = (
        beforeSeq === undefined
          ? db
              .prepare(
                "SELECT data FROM local_messages WHERE room_id = ? AND seq IS NOT NULL ORDER BY seq DESC LIMIT ?",
              )
              .all(roomId, limit + 1)
          : db
              .prepare(
                "SELECT data FROM local_messages WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
              )
              .all(roomId, beforeSeq, limit + 1)
      ).slice(0, limit + 1);
      const local =
        beforeSeq === undefined
          ? db
              .prepare(
                "SELECT data FROM local_messages WHERE room_id = ? AND seq IS NULL ORDER BY rowid",
              )
              .all(roomId)
          : [];
      const room = readRoom(row);
      const members = readMembers(roomId, room);
      const reactions = db
        .prepare("SELECT data FROM local_reactions WHERE room_id = ?")
        .all(roomId)
        .map(({ data }) => json<HubMessageReaction>(data));
      const messages = [...committed.slice(0, limit).reverse(), ...local].map((row) =>
        json<HubLocalMessage>(row.data),
      );
      const approvals = db
        .prepare("SELECT data FROM local_approvals WHERE room_id = ?")
        .all(roomId)
        .map(({ data }) => json<HubAgentApproval>(data));
      const actors = readSnapshotActors(members, messages, reactions, approvals);
      return {
        room,
        members,
        ...(actors ? { actors } : {}),
        reactions,
        approvals,
        messages,
        hasMore:
          committed.length > limit ||
          Math.min((beforeSeq ?? Infinity) - 1, Number(row.last_seq)) - historyStart(roomId) + 1 >
            committed.length,
      };
    },
    listApprovals(): HubLocalApprovalSummary[] {
      return db
        .prepare(`
        SELECT a.data AS approval_data,
          json_extract(r.data, '$.name') AS room_name,
          json_extract(req.data, '$.name') AS requester_name,
          json_extract(ag.data, '$.name') AS agent_name,
          json_extract(ag.data, '$.avatarUrl') AS agent_avatar_url,
          m.data AS request_message,
          json_extract(tr.data, '$.taskNumber') AS task_number,
          json_extract(tr.data, '$.taskKey') AS task_key,
          json_extract(tr.data, '$.groupTaskSeq') AS group_task_seq
        FROM local_approvals a
        LEFT JOIN local_rooms r ON r.id = a.room_id
        LEFT JOIN local_actors req
          ON req.kind = 'user' AND req.id = json_extract(a.data, '$.requesterUserId')
        LEFT JOIN local_actors ag
          ON ag.kind = 'agent' AND ag.id = json_extract(a.data, '$.agentId')
        LEFT JOIN local_messages m
          ON m.room_id = a.room_id AND m.seq = json_extract(a.data, '$.requestSeq')
        LEFT JOIN local_rooms tr
          ON tr.id = json_extract(a.data, '$.taskRoomId')
        WHERE json_extract(a.data, '$.ownerUserId') = ?
        ORDER BY CASE json_extract(a.data, '$.status') WHEN 'pending' THEN 0 ELSE 1 END,
          json_extract(a.data, '$.createdAt') DESC,
          a.id DESC
        LIMIT 100
      `)
        .all(userId)
        .map((row) => {
          const approval = json<HubAgentApproval>(row.approval_data);
          const requestMessage =
            row.request_message === null ? null : json<HubLocalMessage>(row.request_message);
          const taskNumberRaw = row.task_number;
          const taskKeyRaw = row.task_key;
          const groupTaskSeqRaw = row.group_task_seq;
          return {
            ...approval,
            roomName: (row.room_name as string | null) ?? approval.roomName ?? null,
            requesterName:
              (row.requester_name as string | null) ??
              approval.requesterName ??
              approval.outreach?.requesterName ??
              approval.requesterUserId,
            agentName: (row.agent_name as string | null) ?? approval.agentId,
            agentAvatarUrl: (row.agent_avatar_url as string | null) ?? null,
            requestText: requestMessage
              ? clubHubMessageText(requestMessage.body)
              : (approval.requestText ?? approval.outreach?.openingText ?? ""),
            taskNumber: typeof taskNumberRaw === "number" ? taskNumberRaw : null,
            ...(typeof taskKeyRaw === "string" ? { taskKey: taskKeyRaw } : {}),
            ...(typeof groupTaskSeqRaw === "number" ? { groupTaskSeq: groupTaskSeqRaw } : {}),
          };
        });
    },
  };
}
