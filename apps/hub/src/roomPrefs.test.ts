import { HubRoomPrefs } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import type { PushNotice } from "./apns.ts";
import { expectJson, withHub } from "./server.testFixture.ts";

it("会话偏好跨端同步：免打扰私聊只推 @ 本人，移出列表遇新消息回来，免打扰时只有 @ 才回来", async () => {
  const pushes: PushNotice[] = [];
  await withHub(
    true,
    async ({ createUser }) => {
      const [alice, bob, outsider] = await Promise.all([
        createUser("prefs-alice", "Alice"),
        createUser("prefs-bob", "Bob"),
        createUser("prefs-outsider"),
      ]);
      await bob.registerPushDevice({ deviceId: "bob-ios", pushToken: "b".repeat(64) });
      const room = await alice.createDm(bob.user.id);
      const bobSocket = await bob.openSocket();
      const aliceSocket = await alice.openSocket();

      const syncWithPrefs = () => bobSocket.sync({}, null, undefined, 2, ["roomPrefs"]);
      await syncWithPrefs();
      await aliceSocket.sync();
      let seq = 0;
      const send = async (text: string, mentionBob = false) => {
        seq += 1;
        aliceSocket.send({
          type: "msg.send",
          roomId: room.id,
          clientMsgId: `m-${seq}`,
          msgType: "text",
          body: { text },
          ...(mentionBob ? { mentions: [{ actorKind: "user", actorId: bob.user.id }] } : {}),
        });
        await bobSocket.next("msg.new", (frame) => frame.message.clientMsgId === `m-${seq}`);
      };
      const setPrefs = async (body: { muted?: boolean; hidden?: boolean }) =>
        expectJson(await bob.request(`/api/hub/rooms/${room.id}/prefs`, body), HubRoomPrefs);

      expect(
        (await outsider.request(`/api/hub/rooms/${room.id}/prefs`, { muted: true })).status,
      ).toBe(403);

      // 移出列表：其他设备收到偏好更新；新消息到来时 Hub 取消移出。
      expect(await setPrefs({ hidden: true })).toEqual({
        roomId: room.id,
        muted: false,
        hidden: true,
      });
      expect((await bobSocket.next("room.prefs.updated")).prefs.hidden).toBe(true);
      await send("在吗");
      expect((await bobSocket.next("room.prefs.updated")).prefs).toEqual({
        roomId: room.id,
        muted: false,
        hidden: false,
      });

      // 免打扰 + 移出：普通消息不推送也不带回列表，@ 本人才推送并回来。
      await setPrefs({ muted: true, hidden: true });
      await bobSocket.next("room.prefs.updated", ({ prefs }) => prefs.muted && prefs.hidden);
      const pushedBefore = pushes.length;
      await send("普通消息");
      expect(pushes.length).toBe(pushedBefore);
      await send("@Bob 看一下", true);
      expect((await bobSocket.next("room.prefs.updated")).prefs).toEqual({
        roomId: room.id,
        muted: true,
        hidden: false,
      });
      await expect.poll(() => pushes.length).toBe(pushedBefore + 1);

      // 重新同步时整份下发当前偏好。
      const delta = await syncWithPrefs();
      expect(delta.roomPrefs).toEqual([{ roomId: room.id, muted: true, hidden: false }]);
    },
    {
      apnsSender: async (_target, notice) => {
        pushes.push(notice);
      },
    },
  );
});
