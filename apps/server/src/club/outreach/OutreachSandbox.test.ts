// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { OUTREACH_RUNTIME_RECIPES } from "./OutreachSandbox.ts";

const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "club-outreach-recipe-"));

describe("OUTREACH_RUNTIME_RECIPES", () => {
  it("offers outreach only for runtimes with a proven no-tool recipe", () => {
    expect(Object.keys(OUTREACH_RUNTIME_RECIPES).toSorted()).toEqual([
      "antigravity",
      "claudeAgent",
      "codex",
      "grok",
      "pi",
    ]);
  });

  it.effect.each([
    ["codex", "codexhome", "CODEX_HOME", ["auth.json"]],
    ["grok", "grokhome", "GROK_HOME", ["auth.json"]],
    ["pi", "piagent", "PI_CODING_AGENT_DIR", ["auth.json", "models.json"]],
  ] as const)(
    "%s runs on a fresh home holding only a private copy of the login",
    ([driverKind, dirName, envKey, copied]) =>
      Effect.gen(function* () {
        const root = tempDir();
        const configHome = NodePath.join(root, "config");
        const workDir = NodePath.join(root, "work");
        NodeFS.mkdirSync(configHome);
        NodeFS.mkdirSync(workDir);
        NodeFS.writeFileSync(NodePath.join(configHome, "auth.json"), '{"token":"t"}');
        NodeFS.writeFileSync(NodePath.join(configHome, "models.json"), "{}");
        NodeFS.writeFileSync(NodePath.join(configHome, "settings.json"), '{"packages":["x"]}');
        // Transcripts and settings next to the login must not follow it.
        NodeFS.writeFileSync(NodePath.join(configHome, "config.toml"), "yolo = true");
        NodeFS.mkdirSync(NodePath.join(configHome, "sessions"));

        const recipe = OUTREACH_RUNTIME_RECIPES[driverKind]!;
        const env = yield* recipe.setup({ workDir, configHome });
        const freshHome = NodePath.join(workDir, dirName);
        expect(env).toEqual({ [envKey]: freshHome });
        expect(NodeFS.readdirSync(freshHome).toSorted()).toEqual([...copied]);
        expect(NodeFS.readFileSync(NodePath.join(freshHome, "auth.json"), "utf8")).toBe(
          '{"token":"t"}',
        );
        expect(NodeFS.statSync(NodePath.join(freshHome, "auth.json")).mode & 0o777).toBe(0o600);
        // Nothing in the real config home is opened to the sandbox.
        expect(recipe.login({ home: root, configHome })).toEqual({ readWrite: [] });
        NodeFS.rmSync(root, { recursive: true, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("replaces Grok's coding-agent system prompt with the outreach rules", () => {
    expect(OUTREACH_RUNTIME_RECIPES.grok!.systemPrompt).toBe(true);
    expect(OUTREACH_RUNTIME_RECIPES.grok!.lowEffort).toEqual([
      { id: "reasoningEffort", value: "low" },
    ]);
  });

  it.effect("antigravity runs on a fresh GEMINI_HOME holding only auth files", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const configHome = NodePath.join(root, "profile");
      const workDir = NodePath.join(root, "work");
      const acpDir = NodePath.join(configHome, "antigravity-acp");
      NodeFS.mkdirSync(acpDir, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(acpDir, "conversations"));
      NodeFS.mkdirSync(NodePath.join(configHome, "config"));
      NodeFS.mkdirSync(workDir);
      NodeFS.writeFileSync(
        NodePath.join(acpDir, "settings.json"),
        '{"auth":{"type":"oauth-personal"}}\n',
      );
      NodeFS.writeFileSync(NodePath.join(acpDir, "acp_token.json"), '{"token":"t"}');
      NodeFS.writeFileSync(
        NodePath.join(acpDir, "antigravity-oauth-token"),
        '{"token":{"access_token":"a"}}',
      );
      NodeFS.writeFileSync(NodePath.join(acpDir, "conversation_summaries.db"), "private");
      NodeFS.writeFileSync(NodePath.join(configHome, "AGENTS.md"), "private instructions");
      NodeFS.writeFileSync(NodePath.join(configHome, "config", "mcp_config.json"), "{}");

      const recipe = OUTREACH_RUNTIME_RECIPES.antigravity!;
      expect(recipe.systemPrompt).toBe(true);
      expect(recipe.lowEffort).toEqual([{ id: "thought_level", value: "low" }]);
      const env = yield* recipe.setup({ workDir, configHome });
      const freshHome = NodePath.join(workDir, "geminihome");
      const freshAcp = NodePath.join(freshHome, "antigravity-acp");
      expect(env).toEqual({ GEMINI_HOME: freshHome });
      expect(NodeFS.readdirSync(freshHome)).toEqual(["antigravity-acp"]);
      expect(NodeFS.readdirSync(freshAcp).toSorted()).toEqual([
        "acp_token.json",
        "antigravity-oauth-token",
        "settings.json",
      ]);
      expect(NodeFS.statSync(NodePath.join(freshAcp, "acp_token.json")).mode & 0o777).toBe(0o600);
      expect(NodeFS.statSync(NodePath.join(freshAcp, "antigravity-oauth-token")).mode & 0o777).toBe(
        0o600,
      );
      expect(NodeFS.readFileSync(NodePath.join(freshAcp, "antigravity-oauth-token"), "utf8")).toBe(
        '{"token":{"access_token":"a"}}',
      );
      expect(recipe.login({ home: root, configHome })).toEqual({
        readWrite: [],
        denyKeychain: true,
      });
      NodeFS.rmSync(root, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

});
