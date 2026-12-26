import { assert, describe, it } from "@effect/vitest";
import { ThreadId, type OrchestrationV2AppThread } from "@t3tools/contracts";

import {
  CLUB_TASK_INSTRUCTIONS,
  clubContextHidesOrchestrationTools,
  clubTaskContextFor,
  clubTaskInstructionsForTurn,
  formatClubTaskInstructionsBlock,
} from "./clubTaskInstructions.ts";

const makeThread = (
  overrides: Partial<Pick<OrchestrationV2AppThread, "club" | "linkOrigin" | "lineage">> = {},
): Pick<OrchestrationV2AppThread, "club" | "linkOrigin" | "lineage"> => ({
  lineage: {
    rootThreadId: ThreadId.make("thread-root"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  ...overrides,
});

describe("clubTaskInstructions", () => {
  it("resolves context for dm, task, participant, and group room threads only", () => {
    assert.equal(
      clubTaskContextFor(makeThread({ club: { kind: "dm", agentId: "agent-1" } })),
      "dm",
    );
    assert.equal(
      clubTaskContextFor(makeThread({ club: { kind: "task", agentId: "agent-1" } })),
      "task",
    );
    assert.equal(
      clubTaskContextFor(
        makeThread({
          club: {
            kind: "participant",
            agentId: "agent-2",
            sourceThreadId: ThreadId.make("thread-task"),
          },
        }),
      ),
      "participant",
    );
    assert.isUndefined(clubTaskContextFor(makeThread()));
    assert.isUndefined(clubTaskContextFor(makeThread({ club: { kind: "dm" } })));
    assert.equal(
      clubTaskContextFor(
        makeThread({ club: { kind: "room", agentId: "agent-1", hubRoomId: "room-1" } }),
      ),
      "room",
    );
    assert.isUndefined(
      clubTaskContextFor(
        makeThread({
          club: { kind: "dm", agentId: "agent-1" },
          lineage: {
            rootThreadId: ThreadId.make("thread-root"),
            parentThreadId: ThreadId.make("thread-root"),
            relationshipToParent: "subagent",
          },
        }),
      ),
    );
    assert.isUndefined(
      clubTaskContextFor(
        makeThread({
          club: { kind: "dm", agentId: "agent-1" },
          lineage: {
            rootThreadId: ThreadId.make("thread-root"),
            parentThreadId: ThreadId.make("thread-root"),
            relationshipToParent: null,
            sideChat: true,
          },
        }),
      ),
    );
  });

  it("gates DM instructions to user and cross-agent turns while keeping task instructions on agent turns", () => {
    const dm = makeThread({ club: { kind: "dm", agentId: "agent-1" } });
    const task = makeThread({ club: { kind: "task", agentId: "agent-1" } });

    assert.equal(clubTaskInstructionsForTurn(dm, { createdBy: "user" }), CLUB_TASK_INSTRUCTIONS.dm);
    assert.equal(
      clubTaskInstructionsForTurn(dm, {
        createdBy: "agent",
        senderThreadId: ThreadId.make("thread:peer-dm"),
      }),
      CLUB_TASK_INSTRUCTIONS.dm,
    );
    assert.isUndefined(clubTaskInstructionsForTurn(dm, { createdBy: "agent" }));
    assert.isUndefined(clubTaskInstructionsForTurn(dm, { createdBy: "system" }));
    assert.equal(
      clubTaskInstructionsForTurn(task, { createdBy: "agent" }),
      CLUB_TASK_INSTRUCTIONS.task,
    );
  });

  it("formats instructions in a tagged block and fits Codex additionalContext limits", () => {
    const wrapped = formatClubTaskInstructionsBlock(CLUB_TASK_INSTRUCTIONS.dm);
    assert.isTrue(wrapped.startsWith("<club_instructions>\n"));
    assert.isTrue(wrapped.endsWith("\n</club_instructions>"));
    for (const value of Object.values(CLUB_TASK_INSTRUCTIONS)) {
      assert.isBelow(new TextEncoder().encode(value).byteLength, 4_000);
    }
    assert.include(CLUB_TASK_INSTRUCTIONS.task, "final turn");
    assert.include(CLUB_TASK_INSTRUCTIONS.hub_task, "final turn");
    assert.include(CLUB_TASK_INSTRUCTIONS.dm, "club_send_message");
    assert.include(CLUB_TASK_INSTRUCTIONS.dm, "群任务");
    assert.include(CLUB_TASK_INSTRUCTIONS.dm, "club_task_finish");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.dm, "club_group_send_message");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.dm, "club_dm_send");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.dm, "club_work_title");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.dm, "club_agent_send");
    assert.include(CLUB_TASK_INSTRUCTIONS.dm, "club_task_handoff");
    assert.include(CLUB_TASK_INSTRUCTIONS.dm, "club_outreach");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.task, "club_outreach");
    assert.include(CLUB_TASK_INSTRUCTIONS.task, "club_task_finish");
    assert.include(CLUB_TASK_INSTRUCTIONS.task, "club_send_message");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.task, "club_agent_send");
    assert.include(CLUB_TASK_INSTRUCTIONS.task, "club_task_create");
    assert.include(CLUB_TASK_INSTRUCTIONS.task, "club_task_handoff");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.participant, "club_memory_learn");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.participant, "club_message_agent");
    // Hub 群任务不开放点名协作；任务版保留。
    assert.include(CLUB_TASK_INSTRUCTIONS.task, "公开点名");
    assert.notInclude(CLUB_TASK_INSTRUCTIONS.hub_task, "公开点名");
  });

  it("injects the group task decision rules into turns from the Hub room", () => {
    const room = makeThread({ club: { kind: "room", agentId: "agent-1", hubRoomId: "room-1" } });
    const instructions = clubTaskInstructionsForTurn(room, { createdBy: "user" }) ?? "";
    assert.include(instructions, "当场能答完的请求直接群回");
    assert.include(instructions, "优先建群任务");
    assert.include(instructions, "续办原任务");
    assert.include(instructions, "taskCode");
  });

  it("leaves tool usage details to tool descriptions and memory reads to inlined memory", () => {
    for (const [kind, value] of Object.entries(CLUB_TASK_INSTRUCTIONS)) {
      // 记忆已随上下文带入，群记忆过长时由目录提示按需读取。
      assert.notInclude(value, "club_memory_read", kind);
      // 参数级用法只写在工具描述里。
      assert.notInclude(value, "needs_confirmation", kind);
      assert.notInclude(value, "start=false", kind);
      assert.notInclude(value, "默认 complete", kind);
      assert.notInclude(value, "sourceSeq", kind);
      assert.notInclude(value, "target=group", kind);
    }
  });

  it("resolves the hub task context and hides orchestration guidance only in rooms", () => {
    assert.equal(
      clubTaskContextFor(
        makeThread({ club: { kind: "task", agentId: "agent-1", hubRoomId: "room-1" } }),
      ),
      "hub_task",
    );
    assert.equal(
      clubTaskContextFor({
        ...makeThread({ club: { kind: "task", agentId: "agent-1" } }),
        id: "club-hub:room-1:task",
      }),
      "hub_task",
    );
    assert.isTrue(clubContextHidesOrchestrationTools("room"));
    for (const kind of ["dm", "task", "hub_task", "participant", undefined] as const) {
      assert.isFalse(clubContextHidesOrchestrationTools(kind), String(kind));
    }
  });
});
