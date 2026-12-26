import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { hasUnreadClubMention, hasUnreadClubMentionInSortedMessages } from "../clubHubMentions.ts";
import { PrimaryConnectionTarget } from "../connection/model.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

function makeShell(
  id: string,
  opts?: {
    parentThreadId?: string;
    relationshipToParent?: "subagent" | "fork" | null;
    sideChat?: boolean;
    pendingApproval?: boolean;
    title?: string;
  },
): OrchestrationV2ThreadShell {
  return {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: opts?.title ?? `Thread ${id}`,
    ...(opts?.pendingApproval
      ? {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make(`req-${id}`),
            kind: "command" as const,
            createdAt: v2Now,
          },
        }
      : {}),
    lineage: {
      ...v2ThreadShell.lineage,
      parentThreadId: opts?.parentThreadId ? ThreadId.make(opts.parentThreadId) : null,
      relationshipToParent: opts?.relationshipToParent ?? null,
      sideChat: opts?.sideChat ?? false,
    },
  };
}

describe("client-runtime club hot-path performance invariants", () => {
  it("childThreadInputsAtom keeps references stable across 3,300 threads x 200 mounted rows on root updates", () => {
    const env1 = EnvironmentId.make("env-1");
    const env2 = EnvironmentId.make("env-2");
    const env1Threads: OrchestrationV2ThreadShell[] = [];
    const env2Threads: OrchestrationV2ThreadShell[] = [];

    for (let i = 0; i < 1500; i++) {
      env1Threads.push(makeShell(`t1-${i}`));
      env2Threads.push(makeShell(`t2-${i}`));
    }
    for (let i = 0; i < 150; i++) {
      env1Threads.push(
        makeShell(`sub1-${i}`, {
          parentThreadId: `t1-${i}`,
          sideChat: true,
          pendingApproval: i < 15,
        }),
      );
      env2Threads.push(
        makeShell(`sub2-${i}`, {
          parentThreadId: `t2-${i}`,
          sideChat: true,
          pendingApproval: i < 15,
        }),
      );
    }

    const snapshotAtom = Atom.family((_envId: EnvironmentId) =>
      Atom.make<OrchestrationV2ShellSnapshot | null>(v2ShellSnapshot),
    );
    const catalogValueAtom = Atom.make({
      isReady: true,
      entries: new Map(
        [env1, env2].map((id) => [
          id,
          {
            target: new PrimaryConnectionTarget({
              environmentId: id,
              label: "Environment",
              httpBaseUrl: "https://example.test",
              wsBaseUrl: "wss://example.test",
            }),
            profile: Option.none(),
            enabled: true,
          },
        ]),
      ),
    });

    const registry = AtomRegistry.make();
    const atoms = createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
    });

    const snap1: OrchestrationV2ShellSnapshot = { ...v2ShellSnapshot, threads: env1Threads };
    const snap2: OrchestrationV2ShellSnapshot = { ...v2ShellSnapshot, threads: env2Threads };
    registry.set(snapshotAtom(env1), snap1);
    registry.set(snapshotAtom(env2), snap2);

    const rowAtoms = Array.from({ length: 200 }, (_, i) =>
      atoms.childThreadInputsAtom({
        environmentId: i < 100 ? env1 : env2,
        threadId: ThreadId.make(i < 100 ? `t1-${i}` : `t2-${i - 100}`),
      }),
    );
    const unmounts = rowAtoms.map((a) => registry.mount(a));
    const initialValues = rowAtoms.map((a) => registry.get(a));

    for (let tick = 0; tick < 10; tick++) {
      const updated = env1Threads.slice();
      updated[0] = makeShell("t1-0", { title: `Streaming tick ${tick}` });
      registry.set(snapshotAtom(env1), { ...snap1, threads: updated });
      for (const a of rowAtoms) registry.get(a);
    }
    expect(registry.get(rowAtoms[0]!).length).toBe(1);
    expect(registry.get(rowAtoms[50]!).length).toBe(0);
    // Root-only title updates must preserve all 200 mounted row references.
    for (let i = 0; i < rowAtoms.length; i++) {
      expect(registry.get(rowAtoms[i]!)).toBe(initialValues[i]);
    }

    for (const dispose of unmounts) dispose();
    registry.dispose();
  });

  it("hasUnreadClubMentionInSortedMessages matches linear scan across 5,000 sorted messages", () => {
    const messages = Array.from({ length: 5000 }, (_, i) => ({
      seq: i + 1,
      senderKind: "user",
      senderId: "u2",
      mentions: i === 4998 ? [{ actorKind: "user" as const, actorId: "u1" }] : [],
    }));
    expect(hasUnreadClubMention("u1", 4995, messages)).toBe(true);
    expect(hasUnreadClubMentionInSortedMessages("u1", 4995, messages)).toBe(true);
    expect(hasUnreadClubMentionInSortedMessages("u1", 5000, messages)).toBe(false);
  });
});
