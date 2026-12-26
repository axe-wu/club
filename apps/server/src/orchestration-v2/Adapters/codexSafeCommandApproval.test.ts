import { describe, expect, it } from "vite-plus/test";

import { isSafeFullAccessCodexCommandApproval } from "./codexSafeCommandApproval.ts";

const HOME = "/Users/tester";
const TMP = "/var/folders/aa/bbbbbbbbbbbbbbbbbbbbbbbb/T";
const CWD = "/Users/tester/cod/club";

const evaluate = (command: string, cwd: string | null = CWD) =>
  isSafeFullAccessCodexCommandApproval({
    command,
    cwd,
    homeDir: HOME,
    tmpDir: TMP,
  });

describe("isSafeFullAccessCodexCommandApproval", () => {
  it.each([
    [
      "mktemp file cleaned up in EXIT trap with quoted heredoc",
      `/bin/zsh -lc 'pr_body=$(mktemp -t club-pr)
trap '"'"'rm -f "$pr_body"'"'"' EXIT
cat > "$pr_body" <<'"'"'EOF'"'"'
Summary with \`backticks\` and text.
EOF
gh pr create --body-file "$pr_body"'`,
    ],
    [
      "mktemp directory with multi-statement EXIT trap",
      `/bin/zsh -lc 'set -eu
bench=$(mktemp -d /tmp/kobe-pg.XXXXXX)
trap '"'"'pg_ctl -D "$bench/db" -m fast -w stop || true; rm -rf "$bench"'"'"' EXIT
pg_ctl -D "$bench/db" start'`,
    ],
    [
      "derived mktemp filename cleaned up in EXIT trap",
      `/bin/zsh -lc 'probe="$(mktemp apps/web/test/probe-XXXXXX)"
probe_file="\${probe}.renders.tsx"
mv "$probe" "$probe_file"
trap '"'"'rm -f -- "$probe_file"'"'"' EXIT'`,
    ],
    [
      "literal /private/tmp and macOS /var/folders temp paths",
      `/bin/zsh -lc 'set -euo pipefail
rm -rf -- /private/tmp/club-2765-uat.JQsmqw
rm -rf -- /var/folders/jv/8cmz4t4d2y1f9mwkv_86zn440000gn/T/club-release-0.2.33.XKO5Iz044i'`,
    ],
    [
      "PID-suffixed /tmp temp file",
      `/bin/zsh -lc 'git diff --name-only HEAD~1..HEAD > /tmp/club-paths.$$
trap '"'"'rm -f /tmp/club-paths.$$'"'"' EXIT'`,
    ],
    [
      "Club builds export artifact cleanup via variable expansion",
      `/bin/zsh -lc 'export_dir=/Users/tester/.club/builds/club-expo-20261201/export
rm -f -- "$export_dir/DistributionSummary.plist" "$export_dir/Packaging.log"'`,
    ],
    [
      "workspace-internal worktree artifact cleanup",
      `/bin/zsh -lc 'rm -rf "$PWD/.t3/desktop-uat-0.2.17"'`,
    ],
    [
      "read-only diskutil apfs list alongside /tmp cleanup",
      `/bin/zsh -lc 'rm -f /tmp/mac-cleanup-errors.txt; diskutil apfs list'`,
    ],
    [
      "mktemp subpath cleanup guarded by inline || exit without set -e",
      `/bin/zsh -lc 'review_dir=$(mktemp -d /tmp/club-snap-pixels.XXXXXX) || exit 1
cat > "$review_dir/main.cjs" <<'"'"'EOF'"'"'
console.log("ok");
EOF
node "$review_dir/main.cjs"
status=$?
rm -f -- "$review_dir/main.cjs"
if [[ -d "$review_dir/profile" ]]; then
  rm -rf -- "$review_dir/profile"
fi
rmdir -- "$review_dir"
exit "$status"'`,
    ],
    [
      "mktemp subpath cleanup guarded by ${var:?} expansion without set -e",
      `/bin/zsh -lc 'review_dir=$(mktemp -d /tmp/club-snap-pixels.XXXXXX)
rm -f -- "\${review_dir:?}/main.cjs"
rm -rf -- "\${review_dir:?mktemp failed}/profile"'`,
    ],
    [
      "mktemp subpath cleanup guarded by [[ -n ]] || exit and if [[ -z ]]; then exit; fi",
      `/bin/zsh -lc 'dir_a=$(mktemp -d /tmp/club-a.XXXXXX)
[[ -n "$dir_a" ]] || exit 1
dir_b=$(mktemp -d /tmp/club-b.XXXXXX)
if [[ -z "$dir_b" ]]; then
  exit 1
fi
rm -rf -- "$dir_a/sub" "$dir_b/sub"'`,
    ],
    [
      "mktemp subpath cleanup guarded by inline && and if [[ -n && -d ]] branches",
      `/bin/zsh -lc 'review_dir=$(mktemp -d /tmp/club-snap-pixels.XXXXXX)
[ -n "$review_dir" ] && rm -f -- "$review_dir/main.cjs"
if [[ -n "$review_dir" && -d "$review_dir/profile" ]]; then
  rm -rf -- "$review_dir/profile"
fi'`,
    ],
    [
      "mktemp subpath cleanup guarded by negated if ! [ -d ]; then exit 1; fi",
      `/bin/zsh -lc 'review_dir=$(mktemp -d /tmp/club-snap-pixels.XXXXXX)
if ! [ -d "$review_dir" ]; then
  exit 1
fi
rm -rf -- "$review_dir/profile"'`,
    ],
  ])("auto-approves safe cleanup: %s", (_label, command) => {
    expect(evaluate(command)).toBe(true);
  });

  it.each([
    [
      "deleting inside ~/Downloads",
      `/bin/zsh -lc 'set -eu
trial_dir=/Users/tester/Downloads/club-signing-trial.9lZ3kk
rm -rf "$trial_dir/baseline" "$trial_dir/synthetic"'`,
    ],
    [
      "deleting ~/.cache outside workspace",
      `/bin/zsh -lc 'rm -rf "$HOME/.cache/t3code/native-clients"'`,
    ],
    ["deleting root or home directory", `/bin/zsh -lc 'rm -rf /'`],
    ["deleting $HOME directly", `/bin/zsh -lc 'rm -rf "$HOME"'`],
    ["deleting /tmp itself", `/bin/zsh -lc 'rm -rf /tmp'`],
    ["path traversal escaping /tmp", `/bin/zsh -lc 'rm -rf /tmp/foo/../../Users/tester/Documents'`],
    ["unverified variable target", `/bin/zsh -lc 'rm -rf "$target_dir"'`],
    [
      "reassigned variable breaks mktemp guarantee",
      `/bin/zsh -lc 'dir=$(mktemp -d)
dir="$(cat /tmp/untrusted)"
rm -rf "$dir"'`,
    ],
    [
      "subpath under mktemp without set -e",
      `/bin/zsh -lc 'red_dir=$(mktemp -d /tmp/foo.XXXXXX)
trap '"'"'rm -f "$red_dir/file.ts"'"'"' EXIT'`,
    ],
    [
      "subpath under mktemp guarded only by subpath existence check (can expand to /profile)",
      `/bin/zsh -lc 'review_dir=$(mktemp -d /tmp/club-snap.XXXXXX)
if [[ -d "$review_dir/profile" ]]; then
  rm -rf -- "$review_dir/profile"
fi'`,
    ],
    [
      "subpath under mktemp with set -e placed after mktemp",
      `/bin/zsh -lc 'review_dir=$(mktemp -d /tmp/club-snap.XXXXXX)
set -e
rm -rf -- "$review_dir/profile"'`,
    ],
    [
      "subpath under mktemp with set +e before mktemp",
      `/bin/zsh -lc 'set -e
set +e
review_dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "$review_dir/profile"'`,
    ],
    [
      "subpath under mktemp with export/local masking mktemp exit status",
      `/bin/zsh -lc 'set -e
export review_dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "$review_dir/profile"'`,
    ],
    [
      "subpath under mktemp with unquoted [ -n $dir ] or single-quoted [[ -n '$dir' ]]",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
[ -n $dir ] && rm -rf -- "$dir/profile"'`,
    ],
    [
      "subpath under mktemp with single-quoted [[ -n '$dir' ]]",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
[[ -n '"'"'$dir'"'"' ]] && rm -rf -- "$dir/profile"'`,
    ],
    [
      "subpath under mktemp with bare ${dir?} (allows empty string)",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "\${dir?}/profile"'`,
    ],
    [
      "subpath under mktemp inside disjunction or else branch or || && bypass",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
if [[ -n "$dir" || -d "$dir/profile" ]]; then
  rm -rf -- "$dir/profile"
fi'`,
    ],
    [
      "subpath under mktemp inside else branch of positive guard",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
if [[ -n "$dir" ]]; then
  echo ok
else
  rm -rf -- "$dir/profile"
fi'`,
    ],
    [
      "subpath under mktemp bypassed by preceding || before &&",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
true || [ -n "$dir" ] && rm -rf -- "$dir/profile"'`,
    ],
    [
      "subpath under mktemp with trap registered before non-empty guard",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
trap '"'"'rm -rf -- "$dir/profile"'"'"' EXIT
[ -n "$dir" ] || exit 1'`,
    ],
    [
      "subpath under mktemp inside negated if ! [ -n ] branch",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
if ! [ -n "$dir" ]; then
  rm -rf -- "$dir/profile"
fi'`,
    ],
    [
      "subpath under mktemp guarded by escaped literal \\$dir",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
[ -n "\\$dir" ] && rm -rf -- "$dir/profile"'`,
    ],
    [
      "subpath under mktemp with branch-scoped or short-circuit set -e",
      `/bin/zsh -lc 'if false; then set -e; fi
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "$dir/profile"'`,
    ],
    [
      "subpath under mktemp with short-circuit false && set -e",
      `/bin/zsh -lc 'false && set -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "$dir/profile"'`,
    ],
    [
      "subpath under mktemp guarded by top-level || return",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX) || return 1
rm -rf -- "$dir/profile"'`,
    ],
    [
      "subpath under mktemp guarded by redirected || exit",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX) || exit 1 > /nonexistent/log
rm -rf -- "$dir/profile"'`,
    ],
    [
      "subpath under mktemp guarded by redirected exit inside if",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
if [[ -z "$dir" ]]; then
  exit 1 > /nonexistent/log
fi
rm -rf -- "$dir/profile"'`,
    ],
    [
      "trap handler invalidated by later reassignment",
      `/bin/zsh -lc 'set -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
trap '"'"'rm -rf -- "$dir/profile"'"'"' EXIT
dir=/Users/tester/Documents'`,
    ],
    [
      "trap handler invalidated by later unset",
      `/bin/zsh -lc 'set -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
trap '"'"'rm -rf -- "$dir/profile"'"'"' EXIT
unset dir'`,
    ],
    [
      "trap handler invalidated by transient unsafe reassignment before new mktemp",
      `/bin/zsh -lc 'set -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
trap '"'"'rm -rf -- "$dir/profile"'"'"' EXIT
dir=/etc
dir=$(mktemp -d /tmp/club-snap.XXXXXX)'`,
    ],
    [
      "if guard skipped via short-circuit && does not prove non-empty",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
false && if [[ -z "$dir" ]]; then exit 1; fi
rm -rf -- "$dir/profile"'`,
    ],
    [
      "if guard piped into subshell does not terminate outer script",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
if [[ -z "$dir" ]]; then exit 1; fi | cat
rm -rf -- "$dir/profile"'`,
    ],
    [
      "redirected if condition can fail without running test",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
if [[ -z "$dir" ]] > /no/such/path; then exit 1; fi
rm -rf -- "$dir/profile"'`,
    ],
    [
      "redirected short-circuit test can fail without running exit",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
[ -z "$dir" ] > /no/such/path && exit 1
rm -rf -- "$dir/profile"'`,
    ],
    [
      "set -- -e sets positional parameter instead of errexit",
      `/bin/zsh -lc 'set -- -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "$dir/profile"'`,
    ],
    [
      "set - -e and non-option positional args do not enable errexit",
      `/bin/zsh -lc 'set - -e
set foo -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "$dir/profile"'`,
    ],
    [
      "dynamic set argument does not enable errexit",
      `/bin/zsh -lc 'set "$flag" -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "$dir/profile"'`,
    ],
    [
      "trap handler invalidated by parameter-expansion write inside pure assignment",
      `/bin/zsh -lc 'set -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
trap '"'"'rm -rf -- "$dir/profile"'"'"' EXIT
other="\${dir:=/Users/tester/Documents}"'`,
    ],
    [
      "earlier trap mutating variable invalidates later trap handler",
      `/bin/zsh -lc 'set -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
trap '"'"'dir=/Users/tester/Documents'"'"' INT
trap '"'"'rm -rf -- "$dir/profile"'"'"' EXIT'`,
    ],
    [
      "later trap mutating variable invalidates earlier trap handler",
      `/bin/zsh -lc 'set -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
trap '"'"'rm -rf -- "$dir/profile"'"'"' EXIT
trap '"'"'dir=/Users/tester/Documents'"'"' ERR'`,
    ],
    [
      "redirected fi block can fail without running if guard",
      `/bin/zsh -lc 'dir=$(mktemp -d /tmp/club-snap.XXXXXX)
if [[ -z "$dir" ]]; then exit 1; fi > /no/such/path
rm -rf -- "$dir/profile"'`,
    ],
    [
      "conditional mktemp assignment inside unexecuted branch does not mark variable safe",
      `/bin/zsh -lc 'dir=/Users/tester/Documents
if false; then dir=$(mktemp -d /tmp/club-snap.XXXXXX); fi
rm -rf -- "$dir"'`,
    ],
    [
      "mixed escaped dollar and real parameter-expansion write still invalidates trap",
      `/bin/zsh -lc 'set -e
dir=$(mktemp -d /tmp/club-snap.XXXXXX)
trap '"'"'rm -rf -- "$dir/profile"'"'"' EXIT
other="\\$x \${dir:=/Users/tester/Documents}"'`,
    ],
    [
      "top-level local declaration failure does not register variable as mktemp path",
      `/bin/zsh -lc 'dir=/Users/tester/Documents
local dir=$(mktemp -d /tmp/club-snap.XXXXXX)
rm -rf -- "$dir"'`,
    ],
    ["non-rm command never auto-approved", `/bin/zsh -lc 'git status'`],
    ["sudo combined with safe /tmp cleanup", `/bin/zsh -lc 'sudo rm -f /tmp/foo'`],
    [
      "git push --force combined with safe /tmp cleanup",
      `/bin/zsh -lc 'rm -f /tmp/foo && git push --force origin main'`,
    ],
    [
      "rm hidden inside command substitution",
      `/bin/zsh -lc 'echo $(rm -rf /Users/tester/Downloads/a); rm -f /tmp/ok'`,
    ],
    [
      "destructive diskutil subcommand combined with /tmp cleanup",
      `/bin/zsh -lc 'rm -f /tmp/ok && diskutil eraseDisk APFS Test disk2'`,
    ],
    ["unbalanced quotes fail closed", `/bin/zsh -lc 'rm -f /tmp/foo`],
    [
      "unclosed heredoc fails closed",
      `/bin/zsh -lc 'cat <<'"'"'EOF'"'"'
hello
rm -f /tmp/foo'`,
    ],
  ])("blocks unsafe or ambiguous command: %s", (_label, command) => {
    expect(evaluate(command)).toBe(false);
  });

  it("refuses workspace-relative deletion when cwd is home or Downloads", () => {
    expect(evaluate(`/bin/zsh -lc 'rm -rf old-dir'`, HOME)).toBe(false);
    expect(evaluate(`/bin/zsh -lc 'rm -rf old-dir'`, `${HOME}/Downloads`)).toBe(false);
  });
});
