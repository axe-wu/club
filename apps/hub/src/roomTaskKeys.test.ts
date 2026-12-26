import { HubRoomDirectoryResult, HubRoomResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { expectJson, withHub } from "./server.testFixture.ts";

it("群短码全 Hub 唯一自动顺延，各群任务独立从 1 连续自增，群主改短码同步子任务并保留历史别名", async () => {
  await withHub(true, async ({ createUser }) => {
    const owner = await createUser("task-key-owner", "老王");
    await owner.registerNode({
      nodeId: "node-keys",
      name: "Mac",
      agents: [{ id: "agent-keys", name: "小助手", description: "测试", mentionable: true }],
    });

    const firstGroup = await owner.createGroup({
      name: "club开发群",
      members: [{ actorKind: "agent", actorId: "agent-keys" }],
    });
    const secondGroup = await owner.createGroup({
      name: "club开发群",
      members: [{ actorKind: "agent", actorId: "agent-keys" }],
    });
    expect(firstGroup.taskKey).toBe("CLUB");
    expect(secondGroup.taskKey).toBe("CLUB2");

    // 两群任务各自从 1 连续递增，互不跳号。
    const g1t1 = await owner.createTask({
      parentRoomId: firstGroup.id,
      name: "任务一",
      assigneeAgentId: "agent-keys",
    });
    const g2t1 = await owner.createTask({
      parentRoomId: secondGroup.id,
      name: "二群任务一",
      assigneeAgentId: "agent-keys",
    });
    const g1t2 = await owner.createTask({
      parentRoomId: firstGroup.id,
      name: "任务二",
      assigneeAgentId: "agent-keys",
    });
    expect(g1t1).toMatchObject({ taskKey: "CLUB", groupTaskSeq: 1 });
    expect(g2t1).toMatchObject({ taskKey: "CLUB2", groupTaskSeq: 1 });
    expect(g1t2).toMatchObject({ taskKey: "CLUB", groupTaskSeq: 2 });

    // 群主改短码：占用冲突报 409，保留词报 400，合法改码同步更新子任务并记录 previousTaskKeys。
    expect(
      (await owner.patch(`/api/hub/rooms/${firstGroup.id}`, { taskKey: "CLUB2" })).status,
    ).toBe(409);
    expect((await owner.patch(`/api/hub/rooms/${firstGroup.id}`, { taskKey: "MY" })).status).toBe(
      400,
    );

    const renamed = await expectJson(
      await owner.patch(`/api/hub/rooms/${firstGroup.id}`, { taskKey: "DEV" }),
      HubRoomResult,
    );
    expect(renamed.room).toMatchObject({ taskKey: "DEV", previousTaskKeys: ["CLUB"] });

    const refreshedTask = await expectJson(
      await owner.get(`/api/hub/rooms/${g1t1.id}`),
      HubRoomDirectoryResult,
    );
    expect(refreshedTask.room).toMatchObject({
      taskKey: "DEV",
      groupTaskSeq: 1,
      previousTaskKeys: ["CLUB"],
    });
  });
});
