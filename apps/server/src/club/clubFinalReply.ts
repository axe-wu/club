import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

// Claude 等适配器不标 phase：工具调用间的过程说明与最终回复同为无 phase 消息，只取最后一条。
export function selectFinalReply(turnItems: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const answers = turnItems.flatMap((item) =>
    item.type === "assistant_message" && item.phase !== "commentary" ? [item] : [],
  );
  const final = answers.filter((item) => item.phase === "final_answer");
  if (final.length > 0) {
    return final
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join("\n\n");
  }
  return (
    answers
      .map((item) => item.text.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  );
}
