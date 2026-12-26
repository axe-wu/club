import type { EnvironmentId } from "@t3tools/contracts";

/**
 * Club 3.0 试点版停用引导用户为上游仓库点 Star 的弹窗，保留导出以兼容既有调用链。
 */
export async function recordPromptSent(_environmentId: EnvironmentId): Promise<void> {
  return;
}
