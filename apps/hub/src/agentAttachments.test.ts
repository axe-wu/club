import {
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HubSendMessageResult,
  readHubSkillShareCard,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { expectJson, withHub } from "./server.testFixture.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

it("Agent 回复随附图片，群里非 Owner 成员能看到并下载；超限附件拒收", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, member] = await Promise.all([createUser("att-owner"), createUser("att-member")]);
    const ownerSocket = await owner.openSocket();
    const memberSocket = await member.openSocket();
    const node = await owner.registerNode({
      nodeId: "att-node",
      name: "Owner 电脑",
      agents: [{ id: "att-agent", name: "小码" }],
    });
    const room = await owner.createGroup({
      name: "附件群",
      visibility: "public",
      members: [
        { actorKind: "agent", actorId: "att-agent" },
        { actorKind: "user", actorId: member.user.id },
      ],
    });
    await Promise.all([ownerSocket.sync(), memberSocket.sync()]);
    ownerSocket.send({
      type: "msg.send",
      roomId: room.id,
      clientMsgId: "ask",
      msgType: "text",
      body: { text: "@小码 出一张图" },
      mentions: [{ actorKind: "agent", actorId: "att-agent" }],
    });
    await node.nextOf("input.dispatch");

    const commit = (clientMsgId: string, files: Array<{ name: string; dataBase64: string }>) =>
      node.send({
        type: "msg.commit",
        agentId: "att-agent",
        roomId: room.id,
        clientMsgId,
        msgType: "text",
        body: { text: "图已生成" },
        files: files.map((file) => ({ ...file, mimeType: "image/png" })),
      });
    commit("too-big", [
      {
        name: "big.png",
        dataBase64: Buffer.alloc(HUB_MESSAGE_MAX_ATTACHMENT_BYTES + 1).toString("base64"),
      },
    ]);
    expect(await node.next()).toMatchObject({ type: "error", code: "invalid_request" });

    // 扩大上限后支持超过原 10MB 单文件与超过原 4 个附件的常规文件发送。
    const largeDoc = Buffer.alloc(12 * 1024 * 1024, 0x61);
    const largeForm = new FormData();
    largeForm.set("message", JSON.stringify({ clientMsgId: "large-ppt", text: "12MB 汇报" }));
    largeForm.append(
      "file",
      new Blob([largeDoc], {
        type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      }),
      "季度汇报.pptx",
    );
    const largeRes = await owner.postForm(
      `/api/hub/rooms/${room.id}/attachment-messages`,
      largeForm,
    );
    expect(largeRes.status).toBe(200);

    const multiForm = new FormData();
    multiForm.set("message", JSON.stringify({ clientMsgId: "many-files", text: "批量附件" }));
    for (let idx = 0; idx < HUB_MESSAGE_MAX_ATTACHMENTS; idx++) {
      multiForm.append("file", new Blob([PNG], { type: "image/png" }), `img-${idx}.png`);
    }
    const multiRes = await owner.postForm(
      `/api/hub/rooms/${room.id}/attachment-messages`,
      multiForm,
    );
    expect(multiRes.status).toBe(200);

    const tooManyForm = new FormData();
    tooManyForm.set("message", JSON.stringify({ clientMsgId: "too-many", text: "超量附件" }));
    for (let idx = 0; idx < HUB_MESSAGE_MAX_ATTACHMENTS + 1; idx++) {
      tooManyForm.append("file", new Blob([PNG], { type: "image/png" }), `over-${idx}.png`);
    }
    const tooManyRes = await owner.postForm(
      `/api/hub/rooms/${room.id}/attachment-messages`,
      tooManyForm,
    );
    expect(tooManyRes.status).toBe(400);
    expect(await tooManyRes.json()).toMatchObject({
      code: "invalid_request",
      message: `每条消息最多上传 ${HUB_MESSAGE_MAX_ATTACHMENTS} 个附件`,
    });

    commit("reply", [{ name: "chart.png", dataBase64: PNG.toString("base64") }]);
    const { message } = await memberSocket.next(
      "msg.new",
      (frame) => frame.message.clientMsgId === "reply",
    );
    expect(message.senderKind).toBe("agent");
    expect(message.attachments).toMatchObject([
      { name: "chart.png", mimeType: "image/png", sizeBytes: PNG.byteLength },
    ]);
    const download = await member.get(
      `/api/hub/rooms/${room.id}/attachments/${message.attachments![0]!.id}`,
    );
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).equals(PNG)).toBe(true);

    // Agent 代 Owner 通过 attachment-messages 在人人私聊（dm_human）中发图，同事实时收到 actors 与可下载图片
    const dmRoom = await owner.createDm(member.user.id);
    await memberSocket.next("room.joined", (frame) => frame.room.id === dmRoom.id);
    await memberSocket.sync();
    const dmForm = new FormData();
    dmForm.set(
      "message",
      JSON.stringify({
        clientMsgId: "dm-agent-img",
        text: "这是对比截图",
        agentId: "att-agent",
      }),
    );
    dmForm.append("file", new File([PNG], "compare.png", { type: "image/png" }));
    const dmSendRes = await owner.postForm(
      `/api/hub/rooms/${dmRoom.id}/attachment-messages`,
      dmForm,
    );
    expect(dmSendRes.status).toBe(200);
    const dmPush = await memberSocket.next(
      "msg.new",
      (frame) => frame.message.clientMsgId === "dm-agent-img",
    );
    expect(dmPush.message.senderKind).toBe("agent");
    expect(dmPush.message.senderId).toBe("att-agent");
    expect(dmPush.actors?.agents.some((agent) => agent.id === "att-agent")).toBe(true);
    expect(dmPush.message.attachments).toMatchObject([
      { name: "compare.png", mimeType: "image/png", sizeBytes: PNG.byteLength },
    ]);
    const dmDownload = await member.get(
      `/api/hub/rooms/${dmRoom.id}/attachments/${dmPush.message.attachments![0]!.id}`,
    );
    expect(dmDownload.status).toBe(200);
    expect(Buffer.from(await dmDownload.arrayBuffer()).equals(PNG)).toBe(true);
  });
});

it("转发 Skill 分享卡片经 Hub 附件通道传输，房间成员可读卡片与安装包，非成员拒收", async () => {
  await withHub(true, async ({ createUser }) => {
    const [sender, colleague, outsider] = await Promise.all([
      createUser("skill-sender"),
      createUser("skill-colleague"),
      createUser("skill-outsider"),
    ]);
    const colleagueSocket = await colleague.openSocket();
    const room = await sender.createDm(colleague.user.id);
    await colleagueSocket.sync();

    const archive = Buffer.from("PK\x03\x04dummy-skill-archive");
    const form = new FormData();
    form.set(
      "message",
      JSON.stringify({
        clientMsgId: "skill-share-1",
        text: "推荐试试这个发布检查 Skill",
        skillShare: {
          version: 1,
          skillName: "release-check",
          displayName: "发布检查",
          description: "发布前自动核对门禁",
          sourceName: sender.user.name,
          sourceAgentName: "主 Agent",
          archiveName: "release-check.skill.zip",
          fileCount: 2,
          sizeBytes: archive.byteLength,
        },
      }),
    );
    form.append(
      "file",
      new Blob([archive], { type: "application/zip" }),
      "release-check.skill.zip",
    );

    const sentResponse = await sender.postForm(
      `/api/hub/rooms/${room.id}/attachment-messages`,
      form,
    );
    const sent = await expectJson(sentResponse, HubSendMessageResult);
    expect(readHubSkillShareCard(sent.message.body)).toMatchObject({
      skillName: "release-check",
      displayName: "发布检查",
      archiveName: "release-check.skill.zip",
      fileCount: 2,
    });

    const incoming = await colleagueSocket.next(
      "msg.new",
      (frame) => frame.message.clientMsgId === "skill-share-1",
    );
    expect(readHubSkillShareCard(incoming.message.body)?.skillName).toBe("release-check");
    const attachmentId = incoming.message.attachments![0]!.id;

    const allowed = await colleague.get(`/api/hub/rooms/${room.id}/attachments/${attachmentId}`);
    expect(allowed.status).toBe(200);
    expect(Buffer.from(await allowed.arrayBuffer()).equals(archive)).toBe(true);

    const denied = await outsider.get(`/api/hub/rooms/${room.id}/attachments/${attachmentId}`);
    expect(denied.status).toBe(404);
  });
});
