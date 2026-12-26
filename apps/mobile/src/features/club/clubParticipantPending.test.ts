import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@t3tools/client-runtime/state/models";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import {
  createClubTaskParticipantPendingCardsAtom,
  createClubTaskParticipantUserInputsAtom,
  selectClubParticipantUserInput,
} from "./clubParticipantPending";

const ENV_ID = EnvironmentId.make("remote:server");
const TASK_ID = ThreadId.make("task-1");

function makeShell(input: {
  readonly id: string;
  readonly club: EnvironmentThreadShell["club"];
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly pendingSubagentRequest?: EnvironmentThreadShell["pendingSubagentRequest"];
  readonly createdAt?: string;
}): EnvironmentThreadShell {
  return makeThreadShellFixture({
    id: ThreadId.make(input.id),
    environmentId: ENV_ID,
    title: input.id,
    club: input.club,
    createdAt: input.createdAt ?? "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    hasPendingApprovals: input.hasPendingApprovals ?? false,
    hasPendingUserInput: input.hasPendingUserInput ?? false,
    pendingSubagentRequest: input.pendingSubagentRequest ?? null,
  });
}

function makeQuietStructure(
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  runs: ReadonlyArray<{ readonly id: RunId; readonly status: string }> = [],
): EnvironmentThreadStructure {
  return {
    projection: { visibleTurnItems, runs },
  } as unknown as EnvironmentThreadStructure;
}

describe("clubParticipantPending", () => {
  it("separates secret and confirm requests from real user_input requests without blocking other collaborators", () => {
    const taskShell = makeShell({
      id: "task-1",
      club: { kind: "task", agentId: "agent-lead" },
    });
    // Server marks secret_request and club_confirm_request as pendingRuntimeRequest.kind = "user_input"
    // (hasPendingUserInput: true, hasPendingApprovals: false).
    const secretCollab = makeShell({
      id: "collab-secret",
      club: { kind: "participant", agentId: "agent-a", sourceThreadId: TASK_ID },
      hasPendingUserInput: true,
      createdAt: "2026-12-23T00:00:01.000Z",
    });
    const confirmCollab = makeShell({
      id: "collab-confirm",
      club: { kind: "participant", agentId: "agent-b", sourceThreadId: TASK_ID },
      hasPendingUserInput: true,
      createdAt: "2026-12-23T00:00:02.000Z",
    });
    const questionCollab = makeShell({
      id: "collab-question",
      club: { kind: "participant", agentId: "agent-c", sourceThreadId: TASK_ID },
      hasPendingUserInput: true,
      createdAt: "2026-12-23T00:00:03.000Z",
    });

    const pendingByThread = new Map<string, PendingThreadRequests>([
      ["collab-secret", { approvals: [], userInputs: [] }],
      ["collab-confirm", { approvals: [], userInputs: [] }],
      [
        "collab-question",
        {
          approvals: [],
          userInputs: [
            {
              requestId: RuntimeRequestId.make("req-question"),
              createdAt: "2026-12-23T00:00:03.000Z",
              responseCapability: "message",
              dismissible: true,
              questions: [],
            },
          ],
        },
      ],
    ]);

    const activeRunId = RunId.make("run-secret-1");
    const secretItem = {
      visibility: "local",
      item: {
        id: TurnItemId.make("secret-item-1"),
        threadId: secretCollab.id,
        runId: activeRunId,
        type: "secret_request",
        status: "running",
        secretStatus: "pending",
        label: "API Token",
      },
    } as unknown as OrchestrationV2ProjectedTurnItem;

    const confirmItem = {
      visibility: "local",
      item: {
        id: TurnItemId.make("confirm-item-1"),
        threadId: confirmCollab.id,
        type: "club_confirm_request",
        confirmId: "confirm-unique",
        confirmStatus: "pending",
        title: "Confirm action",
      },
    } as unknown as OrchestrationV2ProjectedTurnItem;

    const duplicatedConfirmItem = {
      visibility: "local",
      item: {
        id: TurnItemId.make("confirm-item-dup"),
        threadId: confirmCollab.id,
        type: "club_confirm_request",
        confirmId: "confirm-on-parent",
        confirmStatus: "pending",
        title: "Already on parent",
      },
    } as unknown as OrchestrationV2ProjectedTurnItem;

    const quietByThread = new Map<string, EnvironmentThreadStructure>([
      [
        "task-1",
        makeQuietStructure([
          {
            visibility: "local",
            item: {
              id: TurnItemId.make("parent-confirm"),
              threadId: TASK_ID,
              type: "club_confirm_request",
              confirmId: "confirm-on-parent",
              confirmStatus: "pending",
              title: "Parent copy",
            },
          } as unknown as OrchestrationV2ProjectedTurnItem,
        ]),
      ],
      ["collab-secret", makeQuietStructure([secretItem], [{ id: activeRunId, status: "waiting" }])],
      ["collab-confirm", makeQuietStructure([confirmItem, duplicatedConfirmItem])],
      ["collab-question", makeQuietStructure([])],
    ]);

    const visibleThreadShellsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([
      taskShell,
      secretCollab,
      confirmCollab,
      questionCollab,
    ]);
    const pendingRequestsAtom = (ref: { readonly threadId: ThreadId }) =>
      Atom.make(pendingByThread.get(String(ref.threadId)) ?? null);
    const quietThreadAtom = (ref: { readonly threadId: ThreadId }) =>
      Atom.make(quietByThread.get(String(ref.threadId)) ?? null);

    const userInputsAtom = createClubTaskParticipantUserInputsAtom({
      visibleThreadShellsAtom,
      pendingRequestsAtom,
    });
    const pendingCardsAtom = createClubTaskParticipantPendingCardsAtom({
      visibleThreadShellsAtom,
      pendingRequestsAtom,
      quietThreadAtom,
    });

    const registry = AtomRegistry.make();
    const taskRef = { environmentId: ENV_ID, threadId: TASK_ID };

    // Shared overlay gets only the collaborator with a real user_input_request (not blocked by secret/confirm).
    const userInputEntries = registry.get(userInputsAtom(taskRef));
    expect(userInputEntries.map((entry) => entry.participant.id)).toEqual([questionCollab.id]);

    // Non-input pending area preserves secret & unique confirm cards while excluding the user_input-only collaborator.
    const pendingCardEntries = registry.get(pendingCardsAtom(taskRef));
    expect(pendingCardEntries.map((entry) => entry.participant.id)).toEqual([
      secretCollab.id,
      confirmCollab.id,
    ]);
    expect(pendingCardEntries[0]?.pendingSecrets).toEqual([secretItem]);
    expect(pendingCardEntries[1]?.pendingConfirmItems).toEqual([confirmItem]);
  });

  it("switches the active collaborator user input when focusedParticipantId targets another collaborator", () => {
    const collabA = makeShell({
      id: "collab-a",
      club: { kind: "participant", agentId: "agent-a", sourceThreadId: TASK_ID },
      hasPendingUserInput: true,
    });
    const collabB = makeShell({
      id: "collab-b",
      club: { kind: "participant", agentId: "agent-b", sourceThreadId: TASK_ID },
      hasPendingUserInput: true,
    });
    const entries = [
      {
        participant: collabA,
        userInputs: [
          {
            requestId: RuntimeRequestId.make("req-a"),
            createdAt: "2026-12-23T00:00:01.000Z",
            responseCapability: "message" as const,
            dismissible: true,
            questions: [],
          },
        ],
      },
      {
        participant: collabB,
        userInputs: [
          {
            requestId: RuntimeRequestId.make("req-b"),
            createdAt: "2026-12-23T00:00:02.000Z",
            responseCapability: "message" as const,
            dismissible: true,
            questions: [],
          },
        ],
      },
    ];

    expect(selectClubParticipantUserInput(entries, null)?.participant.id).toBe(collabA.id);
    expect(selectClubParticipantUserInput(entries, collabB.id)?.participant.id).toBe(collabB.id);
    expect(
      selectClubParticipantUserInput(entries, ThreadId.make("collab-unknown"))?.participant.id,
    ).toBe(collabA.id);
  });
});
