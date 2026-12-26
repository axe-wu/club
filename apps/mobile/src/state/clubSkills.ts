import { createClubSkillsEnvironmentAtoms } from "@t3tools/client-runtime/state/club-skills";
import { connectionAtomRuntime } from "../connection/runtime";

export { unwrapClubSkillCommandResult } from "@t3tools/client-runtime/state/club-skills";

export const clubSkillsEnvironment = createClubSkillsEnvironmentAtoms(connectionAtomRuntime);
