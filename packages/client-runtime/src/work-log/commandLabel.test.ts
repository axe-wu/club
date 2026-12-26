import { describe, expect, it } from "vite-plus/test";

import {
  analyzeApprovalCommand,
  commandApprovalFacts,
  commandDisplayText,
  commandProgramName,
} from "./commandLabel.ts";

it("collects approval details from a wrapped package check without treating strings as actions", () => {
  const command = [
    "base=https://downloads.example.org/club",
    "probe=$(mktemp -d)",
    "trap 'rm -rf -- \"$probe\"' EXIT",
    'curl --fail "$base/latest.yml" -o "$probe/feed.yml"',
    '[[ "$path" == Club-0.2.21-arm64.zip ]]',
    "cat <<'DATA'",
    "curl https://ignored.example.org/data -o /tmp/irrelevant",
    "DATA",
    'ditto -x -k "$probe/app.zip" "$probe"',
    'codesign --verify "$probe/Club.app"',
  ].join("\n");
  const quoted = "'" + command.replaceAll("'", "'\\''") + "'";
  expect(commandApprovalFacts("/bin/bash -lc " + quoted)).toEqual({
    sources: ["downloads.example.org"],
    createsTempDirectory: true,
    forcedExitCleanup: true,
    extractsArchive: true,
    verifiesSignature: true,
    archiveVersion: "0.2.21",
  });
  expect(
    commandApprovalFacts("printf '%s' 'trap \"rm -rf /tmp/example\" EXIT'").forcedExitCleanup,
  ).toBe(false);
  expect(
    commandApprovalFacts("curl --referer https://ignored.example.org -o out https://example.org")
      .sources,
  ).toEqual([]);
});

describe("commandProgramName", () => {
  it.each([
    ["/bin/bash --rcfile /tmp/config -c 'git status'", "git"],
    ["zsh -lc 'CI=1 env -u DEBUG sudo -u root vp test run'", "vp"],
    ['"C:\\Program Files\\Git\\bin\\bash.exe" -lc "git status"', "git"],
    // regression: #9371 a multiline script whose later line re-quotes must still label its first program
    ["/bin/zsh -lc 'git status\nsed -n '\"'1,20p' apps/web/src/components/DiffPanel.tsx\"", "git"],
  ])("unwraps shell scripts without executing them: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["sudo -u root pnpm test", "pnpm"],
    ["zsh script.sh -c 'git status'", "zsh"],
    ["my-shell -c 'git status'", "my-shell"],
    ["$HOME/.bun/bin/bun test", "bun"],
  ])("preserves ordinary programs and actual shell launches: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each(["zsh -lc", "zsh -lc 'git status", "zsh -lc 'env'"])(
    "falls back for missing or malformed scripts: %s",
    (command) => {
      expect(commandProgramName(command)).toBeNull();
    },
  );

  it.each([
    "if test -f package.json; then vp test; fi",
    "[[ -f package.json ]]",
    "test -f package.json",
    'for file in *; do echo "$file"; done',
    "check() { vp test; }",
    "{ vp test; }",
    "(( count += 1 ))",
    ". ./script.sh",
    "export NODE_ENV=test",
    "repeat 3 echo ok",
    "return 1",
    "true",
  ])("falls back for shell syntax and internal control commands: %s", (command) => {
    expect(commandProgramName(command)).toBeNull();
  });

  it.each([
    ['rg -n "if|for|while" src', "rg"],
    ["vp test && git status", "vp"],
    ["echo `git status`", "echo"],
    ["cat <(rg needle src)", "cat"],
  ])("uses the first executable-looking program: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["cd packages/client-runtime && vp test run", "vp"],
    ["PATH+=:/tools npm test", "npm"],
    ["cd $(find . -type d | head -1) && git status", "git"],
    ["cd /tmp && # use the selected workspace\nnpm test", "npm"],
    ["cd ${ROOT:-path;with;semicolons} && bun test", "bun"],
  ])("skips leading cd commands and uses the next useful program: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["source ~/.nvm/nvm.sh && nvm use", "nvm"],
    ["unset DEBUG; node app.js", "node"],
    ["/bin/zsh -lc 'source ~/.nvm/nvm.sh && nvm use'", "nvm"],
  ])("skips shell setup commands and uses the next useful program: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["timeout 10s python3 script.py", "python3"],
    ["arch -arch arm64 /opt/tools/check", "check"],
    ["timeout 60 script -q /dev/null env CI=1 node app.js", "node"],
  ])("unwraps process-launch wrappers: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    "command -v git",
    "exec > output.log",
    "env CI=1 cd /tmp && npm test",
    "$PY scripts/check.py",
    "& { Get-Process }",
    "coproc npm test",
  ])("does not treat shell lookup and commandless wrapper forms as executions: %s", (command) => {
    expect(commandProgramName(command)).toBeNull();
  });

  it.each([
    ["hash --help", "hash"],
    ["Exec node app.js", "Exec"],
    ["CD /tmp && npm test", "CD"],
  ])("does not hide legitimate or case-distinct program names: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it("uses the command after leading shell comments", () => {
    expect(commandProgramName("# first comment\n  # second comment\ngit status")).toBe("git");
  });

  it.each([
    [">/tmp/log && npm test", "npm"],
    ["cd /tmp && 2>& 1 node app.js", "node"],
    ["cd /tmp && {output}>/tmp/log deno test", "deno"],
  ])("skips redirections before the next command: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["cd /tmp <<-EOF\n\tnot-a-command\n\tEOF\nbun test", "bun"],
    ["cd /tmp <<A <<B\none\nA\ntwo\nB\ngit status", "git"],
    ["cd /tmp <<EOF && pnpm test\nnot-a-command\nEOF\nbun test", "pnpm"],
  ])("skips heredoc bodies before finding the next command: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it("bounds nested shell unwrapping", () => {
    let command = "git status";
    for (let depth = 0; depth < 9; depth += 1) {
      command = `sh -c '${command.replaceAll("'", "'\\''")}'`;
    }
    expect(commandProgramName(command)).toBeNull();
  });

  it("bounds the number of top-level setup segments", () => {
    const command = [
      ...Array.from({ length: 2_000 }, (_, index) => `export VALUE_${index}=configured`),
      "npm test",
    ].join(";");

    expect(commandProgramName(command)).toBeNull();
  });
});

describe("commandDisplayText with redacted Codex commands", () => {
  // Codex replaces secrets in command text before sending it
  // (codex-rs/secrets/src/sanitizer.rs). Usually the quoting survives.
  it("unwraps a redacted command whose quoting is intact", () => {
    expect(
      commandDisplayText(
        `/bin/zsh -lc 'curl -H "Authorization: Bearer [REDACTED_SECRET]" https://example.com'`,
      ),
    ).toBe('curl -H "Authorization: Bearer [REDACTED_SECRET]" https://example.com');
  });

  // Its secret-assignment pattern can also swallow the backslash of an escaped
  // quote: `token=config[\"apiToken\"]` becomes `token=[REDACTED_SECRET]"apiToken\"]`.
  // The bare quote ends the -lc argument early, so where the script ends is unknown.
  it("keeps the wrapper when redaction broke the quoting", () => {
    const input = `/bin/zsh -lc "python3 -c 'token=[REDACTED_SECRET]"apiToken\\"]; print(token)'"`;
    expect(commandDisplayText(input)).toBe(input);
  });
});

describe("commandDisplayText with Windows shell wrappers", () => {
  it.each([
    [
      `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'"`,
      "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'",
    ],
    [
      `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -NoProfile -Command 'rg -n -F "new Date()" .'`,
      'rg -n -F "new Date()" .',
    ],
    ['cmd.exe /c "npm test"', "npm test"],
  ])("shows %j as %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });
});

describe("commandDisplayText control characters", () => {
  it.each([
    ["printf '\u001b[31mred\u001b[0m'", "printf '␛[31mred␛[0m'"],
    ["zsh -lc 'printf \"\u001b[1m\"'", 'printf "␛[1m"'],
    ["printf 'a\\tb'\r\necho done", "printf 'a\\tb'\r\necho done"],
  ])("shows %j as %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });
});

describe("analyzeApprovalCommand", () => {
  it("expands path variables and detects external deletions alongside git worktree removal", () => {
    const command = [
      "set -eu",
      "old_trial=/Users/tester/cod/club/.worktrees/macos-signing-trial",
      "trial_dir=/Users/tester/Downloads/club-signing-trial.9lZ3kk",
      'git worktree remove --force "$old_trial"',
      'rm -rf "$trial_dir/baseline" "$trial_dir/synthetic"',
    ].join("\n");
    const analysis = analyzeApprovalCommand(`/bin/zsh -lc '${command}'`, {
      cwd: "/Users/tester/cod/club",
    });
    expect(analysis.worktreeRemovals).toEqual([".worktrees/macos-signing-trial"]);
    expect(analysis.deletions).toEqual([
      {
        displayPath: "~/Downloads/club-signing-trial.9lZ3kk/baseline",
        forced: true,
        recursive: true,
        unresolvedVariable: false,
        isExitTrap: false,
        isTempPath: false,
        outsideWorkspace: true,
      },
      {
        displayPath: "~/Downloads/club-signing-trial.9lZ3kk/synthetic",
        forced: true,
        recursive: true,
        unresolvedVariable: false,
        isExitTrap: false,
        isTempPath: false,
        outsideWorkspace: true,
      },
    ]);
  });

  it("extracts simulator uninstall, external cache cleanup, and unresolved variables", () => {
    const simAnalysis = analyzeApprovalCommand(
      `/bin/zsh -lc 'xcrun simctl uninstall DEVICE-1 com.t3tools.t3code.dev && rm -rf "$HOME/.cache/t3code/native-clients"'`,
      { cwd: "/Users/tester/cod/club" },
    );
    expect(simAnalysis.simctlUninstalls).toEqual(["com.t3tools.t3code.dev"]);
    expect(simAnalysis.deletions[0]).toMatchObject({
      displayPath: "~/.cache/t3code/native-clients",
      outsideWorkspace: true,
      unresolvedVariable: false,
    });

    const dynamicAnalysis = analyzeApprovalCommand(`/bin/zsh -lc 'rm -rf "$unknown_dir/out"'`);
    expect(dynamicAnalysis.deletions[0]).toMatchObject({
      displayPath: "$unknown_dir/out",
      unresolvedVariable: true,
    });
  });
});
