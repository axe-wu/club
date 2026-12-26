import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-reference-repo-imports");

describe("t3code/no-reference-repo-imports", () => {
  rule.valid(
    "allows dependencies on workspace code and installed packages",
    `
      export * from "effect/Effect";
      export const load = () => import("./repos/effect.ts");
    `,
  );

  rule.invalid("blocks static imports", 'import "../../.repos/effect/source.ts";');
  rule.invalid("blocks re-exports", 'export * from "../../../.repos/effect/source.ts";');
  rule.invalid("blocks named re-exports", 'export { api } from "../../.repos/effect/source.ts";');
  rule.invalid(
    "blocks dynamic imports of literal paths",
    "export const load = () => import(`../../.repos/effect/source.ts`);",
  );
  rule.invalid("blocks CommonJS imports", 'export const ref = require("../../.repos/tool.js");');
  rule.invalid(
    "blocks type dependencies",
    'export type Ref = typeof import("../../.repos/effect/source.ts");',
  );
  rule.invalid(
    "blocks TypeScript import assignments",
    'import ref = require("../../.repos/effect/source.ts"); export { ref };',
  );
});
