import { describe, expect, it } from "vite-plus/test";
import type {
  ClubAgent,
  HubAgent,
  HubRoomDirectoryMember,
  HubRoomWithMembers,
  HubUser,
} from "@t3tools/contracts";

import {
  resolveGroupMentionTarget,
  resolveJoinedGroupTarget,
  resolvePersonDirectMessageTarget,
  resolveUnifiedActorTarget,
} from "./ClubTargetResolver.ts";

const ts = "2026-12-01T09:00:00.000Z";

function makeRoom(
  id: string,
  name: string,
  members?: ReadonlyArray<HubRoomDirectoryMember>,
): HubRoomWithMembers {
  return {
    id,
    kind: "group",
    visibility: "private",
    name,
    description: null,
    parentRoomId: null,
    sourceSeq: null,
    ownerUserId: "user-owner",
    assigneeAgentId: null,
    taskNumber: null,
    taskStatus: null,
    lastSeq: 1,
    createdAt: ts,
    updatedAt: ts,
    ...(members ? { members } : {}),
  };
}

function makeUser(id: string, name: string, account: string): HubUser {
  return {
    id,
    name,
    account,
    avatarUrl: null,
    createdAt: ts,
  };
}

function makeAgentMember(roomId: string, id: string, name: string): HubRoomDirectoryMember {
  return {
    roomId,
    actorKind: "agent",
    actorId: id,
    lastReadSeq: 0,
    joinedAt: ts,
    actor: {
      id,
      ownerUserId: "user-other",
      nodeId: "node-1",
      name,
      description: "",
      avatarUrl: null,
      mentionable: true,
      status: "online",
      updatedAt: ts,
    },
  };
}

function makeUserMember(
  roomId: string,
  id: string,
  name: string,
  account: string,
): HubRoomDirectoryMember {
  return {
    roomId,
    actorKind: "user",
    actorId: id,
    lastReadSeq: 0,
    joinedAt: ts,
    actor: makeUser(id, name, account),
  };
}

describe("resolveJoinedGroupTarget", () => {
  const rooms = [
    makeRoom("r-club", "club开发群"),
    makeRoom("r-prod", "产品需求群"),
    makeRoom("r-ops", "运维值班群"),
  ];

  it("忽略大小写和空格精确匹配或唯一子串命中时直发", () => {
    expect(resolveJoinedGroupTarget("CLUB 开发群", rooms)).toMatchObject({
      ok: true,
      room: { id: "r-club" },
    });
    expect(resolveJoinedGroupTarget("开发群", rooms)).toMatchObject({
      ok: true,
      room: { id: "r-club" },
    });
  });

  it("多重命中或错字未命中时拒发并返回候选与拼音相似建议", () => {
    expect(resolveJoinedGroupTarget("群", rooms)).toMatchObject({
      ok: false,
      reason: "group_ambiguous",
      candidates: expect.arrayContaining([
        expect.objectContaining({ id: "r-club" }),
        expect.objectContaining({ id: "r-prod" }),
      ]),
    });
    expect(resolveJoinedGroupTarget("club开发裙", rooms)).toMatchObject({
      ok: false,
      reason: "group_not_found",
      suggestions: [expect.objectContaining({ id: "r-club", matchReason: "homophone" })],
    });
  });
});

describe("resolveGroupMentionTarget", () => {
  const members = [
    makeAgentMember("r-club", "agent-ledi", "Claude-乐迪"),
    makeAgentMember("r-club", "agent-ace", "阿策"),
    makeUserMember("r-club", "u-wutong", "吴桐", "test-wt"),
    makeUserMember("r-club", "u-zhangsan", "张三", "zhangsan"),
  ];

  it("群内精确匹配或唯一子串命中（如 乐迪 -> Claude-乐迪）时直发", () => {
    expect(resolveGroupMentionTarget("乐迪", members)).toMatchObject({
      ok: true,
      member: { actorKind: "agent", actorId: "agent-ledi" },
    });
    expect(resolveGroupMentionTarget("@乐迪", members)).toMatchObject({
      ok: true,
      member: { actorKind: "agent", actorId: "agent-ledi" },
    });
    expect(resolveGroupMentionTarget("test-wt", members)).toMatchObject({
      ok: true,
      member: { actorKind: "user", actorId: "u-wutong" },
    });
  });

  it("错别字（如 乐弟、梧同）拒发并按同音拼音优先返回建议", () => {
    expect(resolveGroupMentionTarget("乐弟", members)).toMatchObject({
      ok: false,
      reason: "mention_not_found",
      suggestions: [
        expect.objectContaining({
          actorKind: "agent",
          actorId: "agent-ledi",
          name: "Claude-乐迪",
          matchReason: "homophone",
        }),
      ],
    });
    expect(resolveGroupMentionTarget("梧同", members)).toMatchObject({
      ok: false,
      reason: "mention_not_found",
      suggestions: [
        expect.objectContaining({
          actorKind: "user",
          actorId: "u-wutong",
          name: "吴桐",
          matchReason: "homophone",
        }),
      ],
    });
  });

  it("群内多人重名或子串多重命中时拒发并返回全部候选", () => {
    const duplicated = [...members, makeAgentMember("r-club", "agent-ledi-2", "Codex-乐迪")];
    expect(resolveGroupMentionTarget("乐迪", duplicated)).toMatchObject({
      ok: false,
      reason: "mention_ambiguous",
      candidates: [
        expect.objectContaining({ actorId: "agent-ledi" }),
        expect.objectContaining({ actorId: "agent-ledi-2" }),
      ],
    });
  });
});

describe("resolvePersonDirectMessageTarget", () => {
  const zhangsanA = makeUser("u-zs-1", "张三", "zhangsan01");
  const zhangsanB = makeUser("u-zs-2", "张三", "zhangsan02");
  const lisi = makeUser("u-ls", "李四", "lisi");
  const wutong = makeUser("u-wx", "吴桐", "test-wt");

  it("精确姓名或账号唯一命中时直发", () => {
    expect(resolvePersonDirectMessageTarget("李四", [lisi], [wutong])).toMatchObject({
      ok: true,
      user: { id: "u-ls" },
    });
    expect(
      resolvePersonDirectMessageTarget("zhangsan02", [zhangsanA, zhangsanB], [zhangsanA]),
    ).toMatchObject({
      ok: true,
      user: { id: "u-zs-2" },
    });
  });

  it("禁止子串模糊直发，即使目录里只命中一人也拒发并返回建议", () => {
    expect(resolvePersonDirectMessageTarget("吴", [wutong], [wutong])).toMatchObject({
      ok: false,
      reason: "person_not_found",
      suggestions: [expect.objectContaining({ id: "u-wx", name: "吴桐", account: "test-wt" })],
    });
  });

  it("重名时拒发并返回所有同名候选且优先排序最近联系人", () => {
    expect(
      resolvePersonDirectMessageTarget(
        "张三",
        [zhangsanB, zhangsanA],
        [{ ...zhangsanA, name: "张小三", account: "old-account" }],
      ),
    ).toMatchObject({
      ok: false,
      reason: "person_ambiguous",
      candidates: [
        { id: "u-zs-1", name: "张三", account: "zhangsan01" },
        { id: "u-zs-2", name: "张三", account: "zhangsan02" },
      ],
    });
  });

  it("错别字在全员目录 0 命中时结合本机已同步联系人按同音拼音返回建议", () => {
    expect(resolvePersonDirectMessageTarget("张散", [], [wutong, zhangsanA])).toMatchObject({
      ok: false,
      reason: "person_not_found",
      suggestions: [
        expect.objectContaining({
          id: "u-zs-1",
          name: "张三",
          account: "zhangsan01",
          matchReason: "homophone",
        }),
      ],
    });
    expect(resolvePersonDirectMessageTarget("张三", [], [zhangsanA])).toMatchObject({
      ok: false,
      reason: "person_not_found",
      suggestions: [expect.objectContaining({ id: "u-zs-1", name: "张三" })],
    });
  });
});

describe("resolveUnifiedActorTarget", () => {
  const ownAgent = (name: string): ClubAgent => ({
    name,
    description: "",
    avatarUrl: "",
    defaultProjectId: null,
    modelSelection: null,
  });

  const makeHubAgent = (id: string, name: string, ownerUserId: string): HubAgent => ({
    id,
    ownerUserId,
    nodeId: "node-other",
    name,
    description: "",
    avatarUrl: null,
    mentionable: true,
    status: "online",
    updatedAt: ts,
  });

  const ownAgents: Record<string, ClubAgent> = {
    "own-a": ownAgent("A酱"),
    "own-wang": ownAgent("老王"),
    "own-self": ownAgent("老大"),
  };
  const colleagueWang = makeUser("u-wang", "老王", "wanglei08");
  const colleagueMin = makeUser("u-min", "张敏", "zhangm12");
  const otherAgentWang = makeHubAgent("hub-a-wang", "老王", "u-chen");
  const otherAgentCode = makeHubAgent("hub-a-code", "小码", "u-wang");
  const ownerMap = new Map([
    ["u-wang", "王磊"],
    ["u-chen", "陈默"],
  ]);

  it("跨三类唯一精确命中自有 Agent（如 a酱），不再误查同事通讯录直接失败", () => {
    expect(
      resolveUnifiedActorTarget({
        query: "a酱",
        ownAgents,
        excludeOwnAgentId: "own-self",
        selfOwnerUserId: "u-me",
        directoryUsers: [colleagueMin],
        localUsers: [],
        directoryAgents: [otherAgentCode],
        ownerNamesByUserId: ownerMap,
      }),
    ).toMatchObject({
      ok: true,
      match: { targetKind: "own_agent", agentId: "own-a", agent: { name: "A酱" } },
    });
  });

  it("支持按名字或『所属Owner的小码』唯一精确命中他人 Agent", () => {
    expect(
      resolveUnifiedActorTarget({
        query: "王磊的小码",
        ownAgents,
        excludeOwnAgentId: "own-self",
        selfOwnerUserId: "u-me",
        directoryUsers: [],
        localUsers: [],
        directoryAgents: [otherAgentCode],
        ownerNamesByUserId: ownerMap,
      }),
    ).toMatchObject({
      ok: true,
      match: { targetKind: "other_agent", agent: { id: "hub-a-code" }, ownerName: "王磊" },
    });
    // 显式指定 explicitKind=other_agent 时，即使存在同名同事与自有 Agent 也严格只匹配他人 Agent。
    expect(
      resolveUnifiedActorTarget({
        query: "老王",
        ownAgents,
        excludeOwnAgentId: "own-self",
        selfOwnerUserId: "u-me",
        explicitKind: "other_agent",
        directoryUsers: [colleagueWang],
        localUsers: [colleagueWang],
        directoryAgents: [otherAgentWang],
        ownerNamesByUserId: ownerMap,
      }),
    ).toMatchObject({
      ok: true,
      match: { targetKind: "other_agent", agent: { id: "hub-a-wang" }, ownerName: "陈默" },
    });
  });

  it("跨类型撞名（如『老王』同时命中自有 Agent、同事与他人 Agent）严禁盲发并返回全部候选", () => {
    expect(
      resolveUnifiedActorTarget({
        query: "老王",
        ownAgents,
        excludeOwnAgentId: "own-self",
        selfOwnerUserId: "u-me",
        directoryUsers: [colleagueWang],
        localUsers: [colleagueWang],
        directoryAgents: [otherAgentWang],
        ownerNamesByUserId: ownerMap,
      }),
    ).toMatchObject({
      ok: false,
      reason: "target_ambiguous",
      candidates: [
        expect.objectContaining({ targetKind: "own_agent", id: "own-wang", name: "老王" }),
        expect.objectContaining({
          targetKind: "person",
          id: "u-wang",
          name: "老王",
          account: "wanglei08",
        }),
        expect.objectContaining({
          targetKind: "other_agent",
          id: "hub-a-wang",
          name: "老王",
          ownerName: "陈默",
        }),
      ],
    });
  });

  it("0 精确命中时跨三类返回拼音/相似度建议", () => {
    expect(
      resolveUnifiedActorTarget({
        query: "小马",
        ownAgents,
        excludeOwnAgentId: "own-self",
        selfOwnerUserId: "u-me",
        directoryUsers: [colleagueMin],
        localUsers: [],
        directoryAgents: [otherAgentCode],
        ownerNamesByUserId: ownerMap,
      }),
    ).toMatchObject({
      ok: false,
      reason: "target_not_found",
      suggestions: [
        expect.objectContaining({
          targetKind: "other_agent",
          id: "hub-a-code",
          name: "小码",
          matchReason: "homophone",
        }),
      ],
    });
  });
});
