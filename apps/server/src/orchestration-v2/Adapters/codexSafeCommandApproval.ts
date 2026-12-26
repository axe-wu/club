import * as NodeOS from "node:os";

export interface CodexSafeCommandApprovalInput {
  readonly command: string | null | undefined;
  readonly cwd?: string | null | undefined;
  readonly homeDir?: string | undefined;
  readonly tmpDir?: string | undefined;
}

const MAX_COMMAND_LENGTH = 65_536;
const MAX_STATEMENTS = 256;
const SHELL_EXECUTABLES = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const LEADING_CONTROL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "{",
  "!",
  "time",
  "command",
  "builtin",
  "nocorrect",
  "noglob",
]);
const IGNORABLE_END_KEYWORDS = new Set(["fi", "done", "}", "esac"]);
const DISALLOWED_COMMANDS = new Set(["sudo", "doas", "su", "eval", "xargs", "mkfs", "dd"]);
const DISALLOWED_DISKUTIL_SUBCOMMANDS = new Set([
  "erase",
  "erasedisk",
  "erasevolume",
  "reformat",
  "partitiondisk",
  "zerodisk",
  "randomdisk",
  "secureerase",
  "unmount",
  "unmountdisk",
  "eject",
]);
const RM_LONG_FLAGS = new Set(["--force", "--recursive", "--verbose", "--dir"]);
const RM_SHORT_FLAG_CHARS = new Set(["f", "r", "R", "v", "d", "i"]);

const SENSITIVE_HOME_SUBDIRS = new Set([
  "Downloads",
  "Desktop",
  "Documents",
  "Library",
  "Pictures",
  "Movies",
  "Music",
  "Applications",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
]);

interface ParsedToken {
  readonly value: string;
  readonly quoted: "none" | "single" | "double" | "mixed";
  readonly hasEscapedDollar: boolean;
}

type StatementSeparator = ";" | "\n" | "&&" | "||" | "|" | "&";

interface SplitStatement {
  readonly text: string;
  readonly followedBy: StatementSeparator | null;
}

function normalizePosixPath(value: string): string {
  const isAbsolute = value.startsWith("/");
  const segments: string[] = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..") {
        segments.pop();
      } else if (!isAbsolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(part);
  }
  const joined = segments.join("/");
  if (isAbsolute) return joined ? `/${joined}` : "/";
  return joined || ".";
}

function posixBasename(value: string): string {
  const trimmed = value.replace(/\/+$/u, "");
  const slashIndex = trimmed.lastIndexOf("/");
  return slashIndex === -1 ? trimmed : trimmed.slice(slashIndex + 1);
}

function posixDirname(value: string): string {
  const normalized = normalizePosixPath(value);
  if (normalized === "/") return "/";
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex === -1) return ".";
  return slashIndex === 0 ? "/" : normalized.slice(0, slashIndex);
}

function posixResolve(baseDir: string, target: string): string {
  return target.startsWith("/")
    ? normalizePosixPath(target)
    : normalizePosixPath(`${baseDir}/${target}`);
}

function isStrictDescendant(candidate: string, baseDir: string): boolean {
  const normalizedBase = normalizePosixPath(baseDir);
  if (normalizedBase === "/" || normalizedBase === "" || normalizedBase === ".") return false;
  return candidate.startsWith(`${normalizedBase}/`) && candidate.length > normalizedBase.length + 1;
}

function isSafeWorkspaceCwd(cwd: string, homeDir: string): boolean {
  const normalizedCwd = normalizePosixPath(cwd);
  if (!normalizedCwd.startsWith("/")) return false;
  if (normalizedCwd === "/" || normalizedCwd === "/Users" || normalizedCwd === "/home") {
    return false;
  }
  const normalizedHome = normalizePosixPath(homeDir);
  if (normalizedCwd === normalizedHome) return false;
  for (const subdir of SENSITIVE_HOME_SUBDIRS) {
    const blocked = `${normalizedHome}/${subdir}`;
    if (normalizedCwd === blocked || normalizedCwd.startsWith(`${blocked}/`)) {
      return false;
    }
  }
  return true;
}

function tokenizeLine(input: string): ReadonlyArray<ParsedToken> | null {
  const tokens: ParsedToken[] = [];
  let current = "";
  let hasToken = false;
  let sawSingle = false;
  let sawDouble = false;
  let sawUnquoted = false;
  let sawEscapedDollar = false;
  let quote: "'" | '"' | null = null;
  let substDepth = 0;

  const pushToken = () => {
    if (!hasToken) return;
    const quoted: ParsedToken["quoted"] =
      sawSingle && !sawDouble && !sawUnquoted
        ? "single"
        : sawDouble && !sawSingle && !sawUnquoted
          ? "double"
          : !sawSingle && !sawDouble
            ? "none"
            : "mixed";
    tokens.push({ value: current, quoted, hasEscapedDollar: sawEscapedDollar });
    current = "";
    hasToken = false;
    sawSingle = false;
    sawDouble = false;
    sawUnquoted = false;
    sawEscapedDollar = false;
  };

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
        continue;
      }
      if (char === "\\") {
        const next = input[index + 1];
        if (next === undefined) return null;
        if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
          if (next === "$") sawEscapedDollar = true;
          current += next;
          index += 1;
          continue;
        }
      }
      current += char;
      continue;
    }

    if (substDepth > 0) {
      if (char === "$" && input[index + 1] === "(") {
        substDepth += 1;
        current += "$(";
        index += 1;
        continue;
      }
      if (char === "(") {
        substDepth += 1;
        current += char;
        continue;
      }
      if (char === ")") {
        substDepth -= 1;
        current += char;
        continue;
      }
      current += char;
      hasToken = true;
      sawUnquoted = true;
      continue;
    }

    if (char === "#") {
      if (!hasToken) break;
      current += char;
      sawUnquoted = true;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      pushToken();
      continue;
    }
    if (char === "$" && input[index + 1] === "(") {
      substDepth = 1;
      current += "$(";
      hasToken = true;
      sawUnquoted = true;
      index += 1;
      continue;
    }
    if (char === "'") {
      quote = "'";
      hasToken = true;
      sawSingle = true;
      continue;
    }
    if (char === '"') {
      quote = '"';
      hasToken = true;
      sawDouble = true;
      continue;
    }
    if (char === "\\") {
      const next = input[index + 1];
      if (next === undefined) return null;
      if (next === "\n") {
        index += 1;
        continue;
      }
      if (next === "$") sawEscapedDollar = true;
      current += next;
      hasToken = true;
      sawUnquoted = true;
      index += 1;
      continue;
    }
    current += char;
    hasToken = true;
    sawUnquoted = true;
  }

  if (quote !== null || substDepth !== 0) return null;
  pushToken();
  return tokens;
}

function unwrapShellCommand(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > MAX_COMMAND_LENGTH) return null;
  const statements = splitStatements(trimmed);
  if (statements === null) return null;
  if (statements.length !== 1) return trimmed;
  const tokens = tokenizeLine(statements[0]!.text);
  if (tokens === null || tokens.length === 0) return null;
  const executable = posixBasename(tokens[0]!.value);
  if (!SHELL_EXECUTABLES.has(executable)) return trimmed;

  let scriptIndex: number | null = null;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!.value;
    if (
      token === "-c" ||
      token === "-lc" ||
      token === "-cl" ||
      /^-[a-zA-Z]*c[a-zA-Z]*$/u.test(token)
    ) {
      scriptIndex = index + 1;
      break;
    }
    if (token === "-o" || token === "-O" || token === "--rcfile" || token === "--init-file") {
      index += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      return trimmed;
    }
  }
  if (scriptIndex === null || scriptIndex !== tokens.length - 1) return null;
  return tokens[scriptIndex]!.value;
}

function stripHeredocs(script: string): string | null {
  const lines = script.split(/\r?\n/u);
  const output: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    const heredocMatch = findHeredocSpec(line);
    if (heredocMatch === null) {
      output.push(line);
      index += 1;
      continue;
    }
    output.push(line);
    index += 1;
    let closed = false;
    while (index < lines.length) {
      const bodyLine = lines[index]!;
      const normalizedLine = heredocMatch.stripTabs ? bodyLine.replace(/^\t+/u, "") : bodyLine;
      if (normalizedLine === heredocMatch.delimiter) {
        closed = true;
        index += 1;
        break;
      }
      if (!heredocMatch.quoted && (bodyLine.includes("$(") || bodyLine.includes("`"))) {
        return null;
      }
      index += 1;
    }
    if (!closed) return null;
  }

  return output.join("\n");
}

function findHeredocSpec(
  line: string,
): { readonly delimiter: string; readonly quoted: boolean; readonly stripTabs: boolean } | null {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === '"') quote = null;
      continue;
    }
    if (char === "#") break;
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "<" && line[index + 1] === "<" && line[index + 2] !== "<") {
      const rest = line.slice(index + 2);
      const match = /^(-?)\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/u.exec(
        rest,
      );
      if (!match) return null;
      const stripTabs = match[1] === "-";
      const singleDelim = match[2];
      const doubleDelim = match[3];
      const bareDelim = match[4];
      const delimiter = singleDelim ?? doubleDelim ?? bareDelim;
      if (!delimiter) return null;
      return {
        delimiter,
        quoted:
          singleDelim !== undefined ||
          doubleDelim !== undefined ||
          rest.trimStart().startsWith("\\"),
        stripTabs,
      };
    }
  }
  return null;
}

function splitStatements(script: string): ReadonlyArray<SplitStatement> | null {
  const statements: SplitStatement[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let inDoubleBracket = false;

  const pushCurrent = (separator: StatementSeparator | null) => {
    const trimmed = current.trim();
    if (trimmed) {
      statements.push({ text: trimmed, followedBy: separator });
    }
    current = "";
  };

  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]!;
    if (quote === "'") {
      current += char;
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += char;
      if (char === "\\") {
        const next = script[index + 1];
        if (next === undefined) return null;
        current += next;
        index += 1;
        continue;
      }
      if (char === '"') quote = null;
      continue;
    }

    if (char === "\\") {
      const next = script[index + 1];
      if (next === undefined) return null;
      if (next === "\n") {
        index += 1;
        continue;
      }
      current += char + next;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "#" && (current.length === 0 || /\s$/u.test(current))) {
      while (index < script.length && script[index] !== "\n") {
        index += 1;
      }
      if (!inDoubleBracket && parenDepth === 0) {
        pushCurrent("\n");
      }
      continue;
    }
    if (char === "$" && script[index + 1] === "(") {
      parenDepth += 1;
      current += "$(";
      index += 1;
      continue;
    }
    if (char === "(") {
      parenDepth += 1;
      current += char;
      continue;
    }
    if (char === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      current += char;
      continue;
    }
    if (parenDepth === 0) {
      if (
        !inDoubleBracket &&
        char === "[" &&
        script[index + 1] === "[" &&
        (current.length === 0 || /[\s;(&|]$/u.test(current)) &&
        (index + 2 >= script.length || /\s/u.test(script[index + 2]!))
      ) {
        inDoubleBracket = true;
        current += "[[";
        index += 1;
        continue;
      }
      if (
        inDoubleBracket &&
        char === "]" &&
        script[index + 1] === "]" &&
        /\s$/u.test(current) &&
        (index + 2 >= script.length || /[\s;&|\n]/u.test(script[index + 2]!))
      ) {
        inDoubleBracket = false;
        current += "]]";
        index += 1;
        continue;
      }
    }
    if (parenDepth === 0 && !inDoubleBracket) {
      if (char === "\n" || char === ";") {
        pushCurrent(char);
        continue;
      }
      if (char === "&" && script[index + 1] === "&") {
        pushCurrent("&&");
        index += 1;
        continue;
      }
      if (char === "|" && script[index + 1] === "|") {
        pushCurrent("||");
        index += 1;
        continue;
      }
      if (char === "|" || char === "&") {
        pushCurrent(char);
        continue;
      }
    }
    current += char;
  }

  if (quote !== null || parenDepth !== 0 || inDoubleBracket) return null;
  pushCurrent(null);
  return statements;
}

function containsSubshellRm(script: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === '"') quote = null;
    } else {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        continue;
      }
    }
    if (char === "`") {
      const end = script.indexOf("`", index + 1);
      if (end === -1) return true;
      const inner = script.slice(index + 1, end);
      if (/(?:^|[\s;&|(])(?:\/(?:usr\/)?bin\/)?rm(?:\s|$)/u.test(inner)) return true;
      index = end;
      continue;
    }
    if (char === "$" && script[index + 1] === "(") {
      let depth = 1;
      let cursor = index + 2;
      while (cursor < script.length && depth > 0) {
        if (script[cursor] === "(") depth += 1;
        else if (script[cursor] === ")") depth -= 1;
        cursor += 1;
      }
      if (depth !== 0) return true;
      const inner = script.slice(index + 2, cursor - 1);
      if (/(?:^|[\s;&|(])(?:\/(?:usr\/)?bin\/)?rm(?:\s|$)/u.test(inner)) return true;
    }
  }
  return false;
}

interface EvaluationState {
  readonly homeDir: string;
  readonly tmpDirs: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly mktempVars: Set<string>;
  readonly verifiedNonEmptyMktempVars: Set<string>;
  readonly literalVars: Map<string, string>;
  hasExitOnError: boolean;
  rmCount: number;
}

interface TestGuardAnalysis {
  readonly positiveNonEmptyVars: ReadonlySet<string>;
  readonly negatedEmptyVars: ReadonlySet<string>;
}

const NON_EMPTY_TEST_FLAGS = new Set(["-n", "-d", "-e", "-f"]);

function extractBareVarName(token: ParsedToken, allowUnquoted: boolean): string | null {
  if (token.quoted === "single" || token.quoted === "mixed" || token.hasEscapedDollar) return null;
  if (!allowUnquoted && token.quoted !== "double") return null;
  const match = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/u.exec(token.value);
  return match?.[1] ?? match?.[2] ?? null;
}

function analyzeTestGuard(program: string, args: ReadonlyArray<ParsedToken>): TestGuardAnalysis {
  const empty: TestGuardAnalysis = {
    positiveNonEmptyVars: new Set(),
    negatedEmptyVars: new Set(),
  };
  let body: ReadonlyArray<ParsedToken>;
  let allowUnquoted = false;
  let conjunctionOp: string;
  let disjunctionOp: string;

  if (program === "[") {
    if (args.length < 2 || args.at(-1)?.value !== "]") return empty;
    body = args.slice(0, -1);
    conjunctionOp = "-a";
    disjunctionOp = "-o";
  } else if (program === "[[") {
    if (args.length < 2 || args.at(-1)?.value !== "]]") return empty;
    body = args.slice(0, -1);
    allowUnquoted = true;
    conjunctionOp = "&&";
    disjunctionOp = "||";
  } else if (program === "test") {
    if (args.length < 1) return empty;
    body = args;
    conjunctionOp = "-a";
    disjunctionOp = "-o";
  } else {
    return empty;
  }

  // Never trust a test containing disjunctions or grouped subexpressions.
  if (
    body.some(
      (token) =>
        token.quoted === "none" &&
        (token.value === disjunctionOp || token.value === "(" || token.value === ")"),
    )
  ) {
    return empty;
  }

  // Split by conjunction operator (`&&` for `[[`, `-a` for `[` / `test`).
  const clauses: Array<ReadonlyArray<ParsedToken>> = [];
  let current: ParsedToken[] = [];
  for (const token of body) {
    if (token.quoted === "none" && token.value === conjunctionOp) {
      if (current.length === 0) return empty;
      clauses.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length === 0) return empty;
  clauses.push(current);

  const positiveNonEmptyVars = new Set<string>();
  const negatedEmptyVars = new Set<string>();

  for (const clause of clauses) {
    if (clause.length === 2 && clause[0]!.quoted === "none") {
      const flag = clause[0]!.value;
      const varName = extractBareVarName(clause[1]!, allowUnquoted);
      if (varName && NON_EMPTY_TEST_FLAGS.has(flag)) {
        positiveNonEmptyVars.add(varName);
      } else if (varName && flag === "-z" && clauses.length === 1) {
        negatedEmptyVars.add(varName);
      }
    } else if (
      clauses.length === 1 &&
      clause.length === 3 &&
      clause[0]!.quoted === "none" &&
      clause[0]!.value === "!" &&
      clause[1]!.quoted === "none"
    ) {
      const flag = clause[1]!.value;
      const varName = extractBareVarName(clause[2]!, allowUnquoted);
      if (varName && NON_EMPTY_TEST_FLAGS.has(flag)) {
        negatedEmptyVars.add(varName);
      }
    }
  }

  return { positiveNonEmptyVars, negatedEmptyVars };
}

function isGuaranteedExitTokens(
  rawTokens: ReadonlyArray<ParsedToken>,
  statement: SplitStatement,
  prevSeparator: StatementSeparator | null,
  options: { readonly allowLeadingThen: boolean; readonly allowPrevShortCircuit: boolean },
): boolean {
  if (statement.followedBy === "|" || statement.followedBy === "&") return false;
  if (prevSeparator === "|") return false;
  if (!options.allowPrevShortCircuit && (prevSeparator === "&&" || prevSeparator === "||")) {
    return false;
  }
  const trimmed = statement.text.trim();
  if (trimmed.startsWith("(") || trimmed.endsWith(")")) return false;
  let remaining = rawTokens;
  if (
    options.allowLeadingThen &&
    remaining.length > 0 &&
    remaining[0]!.quoted === "none" &&
    remaining[0]!.value === "then"
  ) {
    remaining = remaining.slice(1);
  }
  if (remaining.length === 0) return false;
  // Redirections run before `exit` and can fail without terminating the script.
  if (stripRedirectionTokens(remaining).length !== remaining.length) return false;
  if (remaining[0]!.value !== "exit") return false;
  if (remaining.length === 1) return true;
  return remaining.length === 2 && /^\d+$/u.test(remaining[1]!.value);
}

function isGuaranteedExitStatement(
  statement: SplitStatement | undefined,
  prevSeparator: StatementSeparator | null,
): boolean {
  if (!statement) return false;
  const rawTokens = tokenizeLine(statement.text.trim());
  if (rawTokens === null || rawTokens.length === 0) return false;
  return isGuaranteedExitTokens(rawTokens, statement, prevSeparator, {
    allowLeadingThen: false,
    allowPrevShortCircuit: true,
  });
}

function expandKnownVariables(raw: string, state: EvaluationState): string {
  let result = raw;
  if (result === "~") return state.homeDir;
  if (result.startsWith("~/")) {
    result = `${state.homeDir}/${result.slice(2)}`;
  }
  const primaryTmp = state.tmpDirs[0] ?? "/tmp";
  result = result.replace(/\$\{TMPDIR:-([^}]+)\}/gu, (_m, fallback: string) =>
    state.tmpDirs[0] ? state.tmpDirs[0] : fallback,
  );
  result = result.replace(/\$\{?TMPDIR\}?(?=$|\/)/gu, primaryTmp);
  result = result.replace(/\$\{?HOME\}?(?=$|\/)/gu, state.homeDir);
  if (state.cwd) {
    result = result.replace(/\$\{?PWD\}?(?=$|\/)/gu, state.cwd);
  }
  // `$$` expands to the current shell PID (digits only), never introducing `/` or `..`.
  result = result.replace(/\$\$/gu, "0");
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    result = result.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu,
      (match, braced?: string, bare?: string) => {
        const name = braced ?? bare ?? "";
        const bound = state.literalVars.get(name);
        if (bound === undefined) return match;
        changed = true;
        return bound;
      },
    );
    if (!changed) break;
  }
  return result;
}

function isSafePathValue(candidate: string, state: EvaluationState): boolean {
  if (!candidate || candidate.includes("$") || candidate.includes("`")) return false;
  if (/(?:^|\/)\.\.(?:\/|$)/u.test(candidate)) return false;

  const isAbsolute = candidate.startsWith("/");
  if (!isAbsolute && (!state.cwd || !isSafeWorkspaceCwd(state.cwd, state.homeDir))) {
    return false;
  }
  const resolved = isAbsolute ? normalizePosixPath(candidate) : posixResolve(state.cwd!, candidate);

  if (/[*?[\]]/u.test(resolved)) {
    const parent = posixDirname(resolved);
    if (/[*?[\]]/u.test(parent)) return false;
    return isSafeDirectoryDescendant(parent, state, /* requireNestedSubdir */ true);
  }

  return isSafeDirectoryDescendant(resolved, state, /* requireNestedSubdir */ false);
}

function isSafeDirectoryDescendant(
  resolved: string,
  state: EvaluationState,
  requireNestedSubdir: boolean,
): boolean {
  const darwinTempMatch = /^(?:\/private)?\/var\/folders\/[^/]+\/[^/]+\/T\/(.+)$/u.exec(resolved);
  if (darwinTempMatch) {
    const relative = darwinTempMatch[1]!;
    if (!requireNestedSubdir || relative.includes("/")) return true;
  }
  const safeRoots: string[] = [
    "/tmp",
    "/private/tmp",
    ...state.tmpDirs,
    `${normalizePosixPath(state.homeDir)}/.club/builds`,
  ];
  if (state.cwd && isSafeWorkspaceCwd(state.cwd, state.homeDir)) {
    safeRoots.push(state.cwd);
  }
  for (const root of safeRoots) {
    if (!isStrictDescendant(resolved, root)) continue;
    if (!requireNestedSubdir) return true;
    const relative = resolved.slice(normalizePosixPath(root).length + 1);
    if (relative.includes("/")) return true;
  }
  return false;
}

function isSafeRmTarget(
  token: ParsedToken,
  state: EvaluationState,
  localGuardedVars: ReadonlySet<string>,
): boolean {
  const rawTarget = token.value;
  if (!rawTarget || rawTarget === "/" || rawTarget === "." || rawTarget === "..") return false;
  if (/(?:^|\/)\.\.(?:\/|$)/u.test(rawTarget)) return false;
  if (rawTarget.includes("$(") || rawTarget.includes("`")) return false;

  if (!token.hasEscapedDollar && token.quoted !== "single") {
    // Parameter expansion `${var:?...}/subpath` aborts in POSIX/bash/zsh when `var` is unset or empty.
    const requiredExpansionMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*):\?[^}$`]*\}(\/.*)?$/u.exec(
      rawTarget,
    );
    if (requiredExpansionMatch) {
      const varName = requiredExpansionMatch[1] ?? "";
      const subpath = requiredExpansionMatch[2];
      if (state.mktempVars.has(varName)) {
        if (!subpath) return true;
        return !subpath.includes("$") && !subpath.includes("..");
      }
    }

    const mktempMatch =
      /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(\/.*)?$/u.exec(rawTarget);
    if (mktempMatch) {
      const varName = mktempMatch[1] ?? mktempMatch[2] ?? "";
      const subpath = mktempMatch[3];
      if (state.mktempVars.has(varName)) {
        if (!subpath) return true;
        if (subpath.includes("$") || subpath.includes("..")) return false;
        return state.verifiedNonEmptyMktempVars.has(varName) || localGuardedVars.has(varName);
      }
    }
  }

  const expanded =
    token.hasEscapedDollar || token.quoted === "single"
      ? rawTarget
      : expandKnownVariables(rawTarget, state);
  return isSafePathValue(expanded, state);
}

function isSafeMktempExpression(rhs: string): boolean {
  const match = /^\$\(mktemp(?:\s+([^)`]+))?\)$/u.exec(rhs);
  if (!match) return false;
  const argString = match[1]?.trim() ?? "";
  if (!argString) return true;
  if (argString.includes("..") || argString.includes("`") || argString.includes("$(")) return false;
  return true;
}

function checkRmInvocation(
  args: ReadonlyArray<ParsedToken>,
  state: EvaluationState,
  localGuardedVars: ReadonlySet<string>,
): boolean {
  let parsingFlags = true;
  const targets: ParsedToken[] = [];

  for (const token of args) {
    const value = token.value;
    if (parsingFlags && value === "--") {
      parsingFlags = false;
      continue;
    }
    if (parsingFlags && value.startsWith("-") && value.length > 1) {
      if (value.startsWith("--")) {
        if (!RM_LONG_FLAGS.has(value)) return false;
        continue;
      }
      for (const ch of value.slice(1)) {
        if (!RM_SHORT_FLAG_CHARS.has(ch)) return false;
      }
      continue;
    }
    parsingFlags = false;
    targets.push(token);
  }

  if (targets.length === 0) return false;
  state.rmCount += 1;
  return targets.every((target) => isSafeRmTarget(target, state, localGuardedVars));
}

function isDisallowedGitCommand(args: ReadonlyArray<ParsedToken>): boolean {
  let index = 0;
  while (index < args.length) {
    const value = args[index]!.value;
    if (value === "-C" || value === "--git-dir" || value === "--work-tree" || value === "-c") {
      index += 2;
      continue;
    }
    if (value.startsWith("-")) {
      index += 1;
      continue;
    }
    const subcommand = value;
    const rest = args.slice(index + 1).map((token) => token.value);
    if (subcommand === "push") {
      return rest.some(
        (arg) =>
          arg === "-f" ||
          arg === "--force" ||
          arg === "--force-with-lease" ||
          arg.startsWith("--force-with-lease="),
      );
    }
    if (subcommand === "reset") {
      return rest.includes("--hard");
    }
    if (subcommand === "clean") {
      return true;
    }
    return false;
  }
  return false;
}

function isDisallowedFindCommand(args: ReadonlyArray<ParsedToken>): boolean {
  const values = args.map((token) => token.value);
  if (values.includes("-delete")) return true;
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === "-exec" || values[index] === "-execdir") {
      const execProgram = posixBasename(values[index + 1] ?? "");
      if (execProgram === "rm") return true;
    }
  }
  return false;
}

function isDisallowedRecursivePermChange(args: ReadonlyArray<ParsedToken>): boolean {
  return args.some((token) => token.value === "-R" || token.value === "--recursive");
}

function stripRedirectionTokens(tokens: ReadonlyArray<ParsedToken>): ReadonlyArray<ParsedToken> {
  const result: ParsedToken[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const value = token.value;
    if (token.quoted === "none" && /^(?:\d+)?(?:>>?|<<-?|<>|&>>?|>&\d*|<\d*)$/u.test(value)) {
      if (!/[<>]&\d+$/u.test(value)) {
        index += 1;
      }
      continue;
    }
    if (
      token.quoted === "none" &&
      (/^(?:\d+)?(?:>>?|<<-?|<)\S/u.test(value) || /^\d*>&\d+$/u.test(value))
    ) {
      continue;
    }
    result.push(token);
  }
  return result;
}

interface IfGuardFrame {
  readonly unconditionalEntry: boolean;
  positiveVars: Set<string>;
  negatedEmptyVars: Set<string>;
  inThen: boolean;
  sawElseOrElif: boolean;
  hadThenStatement: boolean;
  onlyTerminatingInThen: boolean;
}

interface RegisteredTrap {
  readonly handler: string;
  readonly snapshot: EvaluationState;
  readonly invalidatedVars: Set<string>;
}

const VALID_SHELL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const CONTROL_BLOCK_OPENERS = new Set(["for", "while", "until", "case", "select"]);

function collectTokenEmbeddedMutatedVars(
  rawTokens: ReadonlyArray<ParsedToken>,
): ReadonlyArray<string> {
  const mutated: string[] = [];
  for (const token of rawTokens) {
    if (token.quoted === "single") continue;
    for (const match of token.value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):?=/gu)) {
      mutated.push(match[1]!);
    }
    if (token.value.includes("((")) {
      for (const match of token.value.matchAll(
        /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:[+\-*/%&|^]?=|\+\+|--)/gu,
      )) {
        mutated.push(match[1]!);
      }
    }
  }
  return mutated;
}

function collectCommandMutatedVars(
  program: string,
  args: ReadonlyArray<ParsedToken>,
): ReadonlyArray<string> {
  const mutated: string[] = [];
  if (program === "unset") {
    for (const arg of args) {
      if (!arg.value.startsWith("-") && VALID_SHELL_IDENTIFIER.test(arg.value)) {
        mutated.push(arg.value);
      }
    }
  } else if (program === "for" || program === "select") {
    const loopVar = args[0]?.value;
    if (loopVar && VALID_SHELL_IDENTIFIER.test(loopVar)) {
      mutated.push(loopVar);
    }
  } else if (program === "read") {
    for (let idx = 0; idx < args.length; idx += 1) {
      const value = args[idx]!.value;
      if (value === "--") {
        for (const rest of args.slice(idx + 1)) {
          if (VALID_SHELL_IDENTIFIER.test(rest.value)) mutated.push(rest.value);
        }
        break;
      }
      if (value.startsWith("-")) {
        if (value === "-a" || value === "-A") {
          const arrayName = args[idx + 1]?.value;
          if (arrayName && VALID_SHELL_IDENTIFIER.test(arrayName)) mutated.push(arrayName);
          idx += 1;
        } else if (
          value === "-p" ||
          value === "-n" ||
          value === "-N" ||
          value === "-d" ||
          value === "-t" ||
          value === "-u" ||
          value === "-i"
        ) {
          idx += 1;
        }
        continue;
      }
      if (VALID_SHELL_IDENTIFIER.test(value)) {
        mutated.push(value);
      }
    }
  } else if (program === "printf") {
    for (let idx = 0; idx < args.length - 1; idx += 1) {
      if (args[idx]!.value === "-v") {
        const target = args[idx + 1]!.value;
        if (VALID_SHELL_IDENTIFIER.test(target)) mutated.push(target);
      }
    }
  } else if (program === "mapfile" || program === "readarray") {
    mutated.push("MAPFILE");
    for (const arg of args) {
      if (!arg.value.startsWith("-") && VALID_SHELL_IDENTIFIER.test(arg.value)) {
        mutated.push(arg.value);
      }
    }
  } else if (program === "getopts") {
    const target = args[1]?.value;
    if (target && VALID_SHELL_IDENTIFIER.test(target)) mutated.push(target);
  } else if (program === "let") {
    for (const arg of args) {
      for (const match of arg.value.matchAll(
        /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:[+\-*/%&|^]?=|\+\+|--)/gu,
      )) {
        mutated.push(match[1]!);
      }
    }
  }
  return mutated;
}

function tokenHasDynamicExpansion(token: ParsedToken): boolean {
  if (token.quoted === "single") return false;
  if (!token.hasEscapedDollar && token.value.includes("$")) return true;
  return token.value.includes("`");
}

function parseSetErrexitDelta(
  args: ReadonlyArray<ParsedToken>,
): "enable" | "disable" | "none" | "ambiguous" {
  let delta: "enable" | "disable" | "none" = "none";
  for (let idx = 0; idx < args.length; idx += 1) {
    const token = args[idx]!;
    if (tokenHasDynamicExpansion(token)) return "ambiguous";
    const arg = token.value;
    if (arg === "--" || arg === "-") break;
    if (!arg.startsWith("-") && !arg.startsWith("+")) break;
    if (arg === "-o" || arg === "+o") {
      const next = args[idx + 1];
      if (!next) break;
      if (tokenHasDynamicExpansion(next)) return "ambiguous";
      if (next.value === "errexit") {
        delta = arg === "-o" ? "enable" : "disable";
      }
      idx += 1;
      continue;
    }
    if (/^-[a-zA-Z]+$/u.test(arg)) {
      if (arg.includes("e")) delta = "enable";
      if (arg.includes("o")) {
        const next = args[idx + 1];
        if (!next) break;
        if (tokenHasDynamicExpansion(next)) return "ambiguous";
        if (next.value === "errexit") delta = "enable";
        idx += 1;
      }
      continue;
    }
    if (/^\+[a-zA-Z]+$/u.test(arg)) {
      if (arg.includes("e")) delta = "disable";
      if (arg.includes("o")) {
        const next = args[idx + 1];
        if (!next) break;
        if (tokenHasDynamicExpansion(next)) return "ambiguous";
        if (next.value === "errexit") delta = "disable";
        idx += 1;
      }
      continue;
    }
    return "ambiguous";
  }
  return delta;
}

function evaluateScript(
  script: string,
  state: EvaluationState,
  depth: number,
  mutatedVarsOut?: Set<string>,
): boolean {
  if (depth > 2) return false;
  const withoutHeredocs = stripHeredocs(script);
  if (withoutHeredocs === null) return false;
  if (containsSubshellRm(withoutHeredocs)) return false;

  const statements = splitStatements(withoutHeredocs);
  if (statements === null || statements.length > MAX_STATEMENTS) return false;

  const ifGuardStack: IfGuardFrame[] = [];
  const registeredTraps: RegisteredTrap[] = [];
  let controlNestingDepth = 0;
  let andChainGuardedVars = new Set<string>();
  let prevSeparator: StatementSeparator | null = null;

  const activeLocalGuardedVars = (): Set<string> => {
    const guarded = new Set<string>(andChainGuardedVars);
    for (const frame of ifGuardStack) {
      if (frame.inThen) {
        for (const varName of frame.positiveVars) {
          guarded.add(varName);
        }
      }
    }
    return guarded;
  };

  const invalidateVarGuards = (varName: string) => {
    mutatedVarsOut?.add(varName);
    state.mktempVars.delete(varName);
    state.verifiedNonEmptyMktempVars.delete(varName);
    state.literalVars.delete(varName);
    andChainGuardedVars.delete(varName);
    for (const frame of ifGuardStack) {
      frame.positiveVars.delete(varName);
      frame.negatedEmptyVars.delete(varName);
    }
    for (const trap of registeredTraps) {
      trap.invalidatedVars.add(varName);
    }
  };

  for (let stmtIndex = 0; stmtIndex < statements.length; stmtIndex += 1) {
    const statement = statements[stmtIndex]!;
    const nextStatement = statements[stmtIndex + 1];
    const currentPrevSeparator = prevSeparator;
    prevSeparator = statement.followedBy;

    if (currentPrevSeparator !== "&&") {
      andChainGuardedVars = new Set<string>();
    }

    const trimmedStatement = statement.text.trim();
    const isSubshellStatement = trimmedStatement.startsWith("(");
    const rawTokens = tokenizeLine(statement.text);
    if (rawTokens === null) return false;
    if (rawTokens.length === 0) continue;

    // Scan parameter-expansion (`${v:=...}`) and arithmetic (`(( v = ... ))`) writes on every statement,
    // including pure-assignment statements that continue before program dispatch.
    for (const mutatedVar of collectTokenEmbeddedMutatedVars(rawTokens)) {
      invalidateVarGuards(mutatedVar);
    }

    let tokens = stripRedirectionTokens(rawTokens);
    const hasRedirections = tokens.length !== rawTokens.length;
    let sawIfKeyword = false;
    let sawControlConditionPrefix = false;
    let negationCount = 0;
    while (
      tokens.length > 0 &&
      tokens[0]!.quoted === "none" &&
      LEADING_CONTROL_KEYWORDS.has(tokens[0]!.value)
    ) {
      const kw = tokens[0]!.value;
      if (kw === "if") {
        const enclosing = ifGuardStack.at(-1);
        if (enclosing && enclosing.inThen && !enclosing.sawElseOrElif) {
          enclosing.onlyTerminatingInThen = false;
        }
        sawIfKeyword = true;
        sawControlConditionPrefix = true;
        ifGuardStack.push({
          unconditionalEntry:
            ifGuardStack.length === 0 &&
            controlNestingDepth === 0 &&
            !isSubshellStatement &&
            currentPrevSeparator !== "&&" &&
            currentPrevSeparator !== "||" &&
            currentPrevSeparator !== "|",
          positiveVars: new Set(),
          negatedEmptyVars: new Set(),
          inThen: false,
          sawElseOrElif: false,
          hadThenStatement: false,
          onlyTerminatingInThen: true,
        });
      } else if (kw === "then") {
        const top = ifGuardStack.at(-1);
        if (top) {
          top.inThen = true;
        }
      } else if (kw === "elif") {
        sawControlConditionPrefix = true;
        const top = ifGuardStack.at(-1);
        if (top) {
          top.inThen = false;
          top.sawElseOrElif = true;
          top.positiveVars.clear();
          top.negatedEmptyVars.clear();
        }
      } else if (kw === "else") {
        const top = ifGuardStack.at(-1);
        if (top) {
          top.inThen = false;
          top.sawElseOrElif = true;
          top.positiveVars.clear();
          top.negatedEmptyVars.clear();
        }
      } else if (kw === "!") {
        negationCount += 1;
        sawControlConditionPrefix = true;
      } else if (kw === "{") {
        controlNestingDepth += 1;
      }
      tokens = tokens.slice(1);
    }

    let fiPopCount = 0;
    let controlBlockCloseCount = 0;
    while (
      tokens.length > 0 &&
      tokens.at(-1)!.quoted === "none" &&
      IGNORABLE_END_KEYWORDS.has(tokens.at(-1)!.value)
    ) {
      const endKw = tokens.at(-1)!.value;
      if (endKw === "fi") {
        fiPopCount += 1;
      } else {
        controlBlockCloseCount += 1;
      }
      tokens = tokens.slice(0, -1);
    }

    const popEndFrames = () => {
      for (let i = 0; i < fiPopCount; i += 1) {
        const popped = ifGuardStack.pop();
        if (
          popped &&
          popped.unconditionalEntry &&
          ifGuardStack.length === 0 &&
          controlNestingDepth === 0 &&
          !hasRedirections &&
          statement.followedBy !== "|" &&
          statement.followedBy !== "&" &&
          !popped.sawElseOrElif &&
          popped.hadThenStatement &&
          popped.onlyTerminatingInThen &&
          popped.negatedEmptyVars.size > 0
        ) {
          for (const varName of popped.negatedEmptyVars) {
            if (state.mktempVars.has(varName)) {
              state.verifiedNonEmptyMktempVars.add(varName);
            }
          }
        }
      }
      if (controlBlockCloseCount > 0) {
        controlNestingDepth = Math.max(0, controlNestingDepth - controlBlockCloseCount);
      }
    };

    if (tokens.length === 0) {
      popEndFrames();
      continue;
    }

    // Track loop/case/function nesting so branch-local `set -e` or guards never leak to top level.
    const leadingHead = tokens[0]!;
    if (
      leadingHead.quoted === "none" &&
      (CONTROL_BLOCK_OPENERS.has(leadingHead.value) ||
        leadingHead.value === "function" ||
        leadingHead.value.endsWith("()"))
    ) {
      controlNestingDepth += 1;
    }

    const activeIfTop = ifGuardStack.at(-1);
    if (activeIfTop && activeIfTop.inThen && !activeIfTop.sawElseOrElif) {
      activeIfTop.hadThenStatement = true;
      if (
        !isGuaranteedExitTokens(rawTokens, statement, currentPrevSeparator, {
          allowLeadingThen: true,
          allowPrevShortCircuit: false,
        })
      ) {
        activeIfTop.onlyTerminatingInThen = false;
      }
    }

    let hadDeclarationPrefix = false;
    if (
      tokens[0]!.value === "export" ||
      tokens[0]!.value === "local" ||
      tokens[0]!.value === "readonly" ||
      tokens[0]!.value === "declare" ||
      tokens[0]!.value === "typeset"
    ) {
      hadDeclarationPrefix = true;
      tokens = tokens.slice(1);
      while (tokens.length > 0 && tokens[0]!.value.startsWith("-")) {
        tokens = tokens.slice(1);
      }
      if (tokens.length === 0) {
        popEndFrames();
        continue;
      }
    }

    // Track variable assignments at the start of the statement.
    let cursor = 0;
    while (cursor < tokens.length) {
      const token = tokens[cursor]!;
      const assignment = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$/su.exec(token.value);
      if (!assignment) break;
      const name = assignment[1]!;
      const op = assignment[2]!;
      const rhs = assignment[3]!;
      invalidateVarGuards(name);
      const isUnconditionalAssignment =
        ifGuardStack.length === 0 &&
        controlNestingDepth === 0 &&
        !isSubshellStatement &&
        !hasRedirections &&
        !hadDeclarationPrefix &&
        !sawControlConditionPrefix &&
        currentPrevSeparator !== "&&" &&
        currentPrevSeparator !== "||" &&
        currentPrevSeparator !== "|";
      if (
        isUnconditionalAssignment &&
        op === "=" &&
        !token.hasEscapedDollar &&
        tokens.length === 1 &&
        statement.followedBy !== "|" &&
        statement.followedBy !== "&"
      ) {
        if (isSafeMktempExpression(rhs)) {
          state.mktempVars.add(name);
          const protectedByErrexit =
            state.hasExitOnError && statement.followedBy !== "&&" && statement.followedBy !== "||";
          const protectedByOrExit =
            statement.followedBy === "||" &&
            isGuaranteedExitStatement(nextStatement, statement.followedBy);
          if (protectedByErrexit || protectedByOrExit) {
            state.verifiedNonEmptyMktempVars.add(name);
          }
        } else {
          const derivedMktemp =
            /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))([A-Za-z0-9._-]+)$/u.exec(
              rhs,
            );
          const derivedBase = derivedMktemp?.[1] ?? derivedMktemp?.[2];
          if (derivedBase && state.mktempVars.has(derivedBase) && !rhs.includes("..")) {
            state.mktempVars.add(name);
          } else if (rhs && !rhs.includes("$(") && !rhs.includes("`")) {
            const expanded = expandKnownVariables(rhs, state);
            if (!expanded.includes("$")) {
              state.literalVars.set(name, expanded);
            }
          }
        }
      }
      cursor += 1;
    }
    if (cursor >= tokens.length) {
      if (activeIfTop && !activeIfTop.inThen && !activeIfTop.sawElseOrElif) {
        if (currentPrevSeparator !== "&&") {
          activeIfTop.positiveVars.clear();
        }
        activeIfTop.negatedEmptyVars.clear();
      }
      popEndFrames();
      continue;
    }

    const programToken = tokens[cursor]!.value;
    const program = posixBasename(programToken);
    const args = tokens.slice(cursor + 1);

    for (const mutatedVar of collectCommandMutatedVars(program, args)) {
      invalidateVarGuards(mutatedVar);
    }

    if (DISALLOWED_COMMANDS.has(program)) return false;

    if (program === "[" || program === "[[" || program === "test") {
      const testGuard =
        hasRedirections ||
        statement.followedBy === "|" ||
        statement.followedBy === "&" ||
        currentPrevSeparator === "|" ||
        isSubshellStatement
          ? { positiveNonEmptyVars: new Set<string>(), negatedEmptyVars: new Set<string>() }
          : analyzeTestGuard(program, args);
      const effectivePositive =
        negationCount === 0
          ? testGuard.positiveNonEmptyVars
          : negationCount === 1
            ? testGuard.negatedEmptyVars
            : new Set<string>();
      const effectiveNegatedEmpty =
        negationCount === 0
          ? testGuard.negatedEmptyVars
          : negationCount === 1
            ? testGuard.positiveNonEmptyVars
            : new Set<string>();
      const topIf = ifGuardStack.at(-1);
      if (topIf && !topIf.inThen && !topIf.sawElseOrElif) {
        if (sawIfKeyword || (currentPrevSeparator !== "&&" && currentPrevSeparator !== "||")) {
          topIf.positiveVars = new Set(effectivePositive);
          topIf.negatedEmptyVars = new Set(effectiveNegatedEmpty);
        } else if (currentPrevSeparator === "&&") {
          for (const varName of effectivePositive) {
            topIf.positiveVars.add(varName);
          }
          // A compound `A && B` failing does not guarantee `A` failed.
          topIf.negatedEmptyVars.clear();
        } else if (currentPrevSeparator === "||") {
          topIf.positiveVars.clear();
          topIf.negatedEmptyVars.clear();
        }
      } else {
        const isUnconditionalTopLevel =
          ifGuardStack.length === 0 &&
          controlNestingDepth === 0 &&
          !isSubshellStatement &&
          !sawControlConditionPrefix &&
          negationCount === 0 &&
          currentPrevSeparator !== "&&" &&
          currentPrevSeparator !== "||" &&
          currentPrevSeparator !== "|";
        if (
          isUnconditionalTopLevel &&
          statement.followedBy === "||" &&
          isGuaranteedExitStatement(nextStatement, statement.followedBy)
        ) {
          for (const varName of effectivePositive) {
            if (state.mktempVars.has(varName)) {
              state.verifiedNonEmptyMktempVars.add(varName);
            }
          }
        } else if (
          isUnconditionalTopLevel &&
          statement.followedBy === "&&" &&
          isGuaranteedExitStatement(nextStatement, statement.followedBy)
        ) {
          for (const varName of effectiveNegatedEmpty) {
            if (state.mktempVars.has(varName)) {
              state.verifiedNonEmptyMktempVars.add(varName);
            }
          }
        } else if (
          !sawControlConditionPrefix &&
          negationCount === 0 &&
          currentPrevSeparator !== "||" &&
          currentPrevSeparator !== "|" &&
          statement.followedBy === "&&"
        ) {
          for (const varName of effectivePositive) {
            andChainGuardedVars.add(varName);
          }
        }
      }
      popEndFrames();
      continue;
    }

    // Any non-test command inside an `if` header resets or invalidates the header condition guards.
    if (activeIfTop && !activeIfTop.inThen && !activeIfTop.sawElseOrElif) {
      if (currentPrevSeparator !== "&&") {
        activeIfTop.positiveVars.clear();
      }
      activeIfTop.negatedEmptyVars.clear();
    }

    if (program === "set") {
      const canEnableExitOnError =
        ifGuardStack.length === 0 &&
        controlNestingDepth === 0 &&
        !isSubshellStatement &&
        !sawControlConditionPrefix &&
        !hasRedirections &&
        currentPrevSeparator !== "&&" &&
        currentPrevSeparator !== "||" &&
        currentPrevSeparator !== "|" &&
        statement.followedBy !== "|" &&
        statement.followedBy !== "&";
      const delta = parseSetErrexitDelta(args);
      if (delta === "enable") {
        if (canEnableExitOnError) {
          state.hasExitOnError = true;
        }
      } else if (delta === "disable" || delta === "ambiguous") {
        state.hasExitOnError = false;
      }
      popEndFrames();
      continue;
    }

    if (program === "rm") {
      if (!checkRmInvocation(args, state, activeLocalGuardedVars())) return false;
      popEndFrames();
      continue;
    }

    if (program === "trap") {
      const trapArgs = args[0]?.value === "--" ? args.slice(1) : args;
      const firstArg = trapArgs[0]?.value ?? "";
      if (
        trapArgs.length >= 2 &&
        firstArg !== "" &&
        firstArg !== "-" &&
        firstArg !== "-p" &&
        firstArg !== "-l"
      ) {
        const snapshot: EvaluationState = {
          ...state,
          mktempVars: new Set(state.mktempVars),
          verifiedNonEmptyMktempVars: new Set(state.verifiedNonEmptyMktempVars),
          literalVars: new Map(state.literalVars),
        };
        const trapState: EvaluationState = {
          ...snapshot,
          mktempVars: new Set(snapshot.mktempVars),
          verifiedNonEmptyMktempVars: new Set(snapshot.verifiedNonEmptyMktempVars),
          literalVars: new Map(snapshot.literalVars),
        };
        const trapMutatedVars = new Set<string>();
        if (!evaluateScript(firstArg, trapState, depth + 1, trapMutatedVars)) return false;
        state.rmCount = trapState.rmCount;
        registeredTraps.push({
          handler: firstArg,
          snapshot,
          invalidatedVars: new Set(trapMutatedVars),
        });
        // Any variable mutated inside a trap handler can affect other traps and later statements.
        for (const mutatedVar of trapMutatedVars) {
          invalidateVarGuards(mutatedVar);
        }
      }
      popEndFrames();
      continue;
    }

    if (program === "git" && isDisallowedGitCommand(args)) return false;
    if (program === "find" && isDisallowedFindCommand(args)) return false;
    if (program === "diskutil") {
      const subcommand = args[0]?.value.toLowerCase() ?? "";
      const second = args[1]?.value.toLowerCase() ?? "";
      if (
        DISALLOWED_DISKUTIL_SUBCOMMANDS.has(subcommand) ||
        (subcommand === "apfs" && (second.startsWith("delete") || second.startsWith("erase")))
      ) {
        return false;
      }
    }
    if ((program === "chmod" || program === "chown") && isDisallowedRecursivePermChange(args)) {
      return false;
    }
    popEndFrames();
  }

  for (const trap of registeredTraps) {
    if (trap.invalidatedVars.size === 0) continue;
    const recheckState: EvaluationState = {
      ...trap.snapshot,
      mktempVars: new Set(
        [...trap.snapshot.mktempVars].filter((name) => !trap.invalidatedVars.has(name)),
      ),
      verifiedNonEmptyMktempVars: new Set(
        [...trap.snapshot.verifiedNonEmptyMktempVars].filter(
          (name) => !trap.invalidatedVars.has(name),
        ),
      ),
      literalVars: new Map(
        [...trap.snapshot.literalVars].filter(([name]) => !trap.invalidatedVars.has(name)),
      ),
    };
    if (!evaluateScript(trap.handler, recheckState, depth + 1)) return false;
  }

  return true;
}

export function isSafeFullAccessCodexCommandApproval(
  input: CodexSafeCommandApprovalInput,
): boolean {
  const command = input.command?.trim();
  if (!command) return false;

  const unwrapped = unwrapShellCommand(command);
  if (unwrapped === null) return false;

  const homeDir = normalizePosixPath(input.homeDir ?? NodeOS.homedir());
  const rawTmpDir = normalizePosixPath(input.tmpDir ?? NodeOS.tmpdir());
  const tmpDirs = [rawTmpDir];
  if (rawTmpDir.startsWith("/var/") && !tmpDirs.includes(`/private${rawTmpDir}`)) {
    tmpDirs.push(`/private${rawTmpDir}`);
  } else if (rawTmpDir.startsWith("/private/var/")) {
    const unprefixed = rawTmpDir.slice("/private".length);
    if (!tmpDirs.includes(unprefixed)) tmpDirs.push(unprefixed);
  }

  const state: EvaluationState = {
    homeDir,
    tmpDirs,
    cwd: input.cwd ? normalizePosixPath(input.cwd) : undefined,
    mktempVars: new Set(),
    verifiedNonEmptyMktempVars: new Set(),
    literalVars: new Map(),
    hasExitOnError: false,
    rmCount: 0,
  };

  const ok = evaluateScript(unwrapped, state, 0);
  return ok && state.rmCount > 0;
}
