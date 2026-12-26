import * as Schema from "effect/Schema";

/**
 * Seatbelt profile for outreach turns, which answer an untrusted colleague: homes, volumes and the
 * per-user temp area stay closed except the runtime's install, login and per-call paths, and
 * loopback is closed so the local Club server is unreachable. Bump the version on any rule change.
 */
export const OUTREACH_SANDBOX_PROFILE_VERSION = 3;

/** Trees denied besides the home: every user's files, mounted volumes, per-user temp and caches. */
export const OUTREACH_DENIED_ROOTS: ReadonlyArray<string> = [
  "/Users",
  "/Volumes",
  "/private/var/folders",
];

export interface OutreachSandboxPaths {
  /** Real path of the Owner's home; it and the standard denied roots are closed unless listed. */
  readonly home: string;
  /** Directory trees the runtime may read (install roots). */
  readonly read: ReadonlyArray<string>;
  /** Single files the runtime may read. */
  readonly readFiles?: ReadonlyArray<string>;
  /** Directory trees the runtime may read and write (login state, the per-call directory). */
  readonly readWrite: ReadonlyArray<string>;
  /** Files matched by prefix the runtime may read and write, such as `~/.claude.json` and its backups. */
  readonly readWritePrefixes?: ReadonlyArray<string>;
  /** Trees denied again after the allowances, such as transcripts inside an allowed config dir. */
  readonly denyRead?: ReadonlyArray<string>;
  /**
   * Lease sandboxes: no writes anywhere except `readWrite` trees and the terminal devices. The
   * Xcode tool shims (`/usr/bin/git`, `/usr/bin/python3`) keep a lookup cache in the per-user temp
   * area; that one file pattern stays writable so they do not spam errors.
   */
  readonly confineWrites?: boolean;
  /** Loopback ports still reachable, such as the credential proxy and the lease's own services. */
  readonly loopbackPorts?: ReadonlyArray<number>;
  /** Closes the keychain daemon, so `security` and keychain APIs cannot read stored secrets. */
  readonly denyKeychain?: boolean;
}

export class OutreachSandboxProfileError extends Schema.TaggedError<OutreachSandboxProfileError>()(
  "OutreachSandboxProfileError",
  { path: Schema.String },
) {}

const isInside = (root: string, path: string) => path === root || path.startsWith(`${root}/`);

/** Seatbelt string literals take only printable paths; a quote or control character could end the rule. */
const literal = (path: string) => {
  if (!path.startsWith("/") || /["\\\p{Cc}]/u.test(path)) {
    throw new OutreachSandboxProfileError({ path });
  }
  return `"${path.replace(/\/+$/u, "") || "/"}"`;
};

const escapeRegex = (path: string) => path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Node and the runtimes `realpath` every path they open, which lstat's each parent. With a tree
 * denied, each ancestor between its root and an allowed path needs its metadata allowed explicitly.
 */
export function ancestorsWithin(root: string, path: string): ReadonlyArray<string> {
  if (!isInside(root, path) || path === root) return [];
  const result = [root];
  const parts = path.slice(root.length + 1).split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = `${current}/${part}`;
    result.push(current);
  }
  return result;
}

export function buildOutreachSandboxProfile(paths: OutreachSandboxPaths): string {
  const home = paths.home.replace(/\/+$/u, "");
  const roots = [...new Set([home, ...OUTREACH_DENIED_ROOTS])];
  const readFiles = paths.readFiles ?? [];
  const prefixes = paths.readWritePrefixes ?? [];
  const allowed = [...paths.read, ...readFiles, ...paths.readWrite, ...prefixes];
  const metadata = new Set<string>();
  for (const path of allowed) {
    for (const root of roots) {
      for (const ancestor of ancestorsWithin(root, path)) metadata.add(ancestor);
    }
  }
  for (const prefix of prefixes) {
    if (roots.some((root) => isInside(root, prefix))) metadata.add(prefix);
  }
  const lines = [
    "(version 1)",
    "(allow default)",
    `(deny file-read* file-write* ${roots.map((root) => `(subpath ${literal(root)})`).join(" ")})`,
    // Loopback reaches the local Club server and every other local service; the model API is public.
    `(deny network-outbound (remote ip "localhost:*"))`,
  ];
  if (paths.confineWrites) {
    lines.push(
      `(deny file-write* (subpath "/"))`,
      `(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    );
  }
  const ports = paths.loopbackPorts ?? [];
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new OutreachSandboxProfileError({ path: `localhost:${port}` });
    }
  }
  if (ports.length > 0) {
    lines.push(
      `(allow network-outbound ${ports.map((port) => `(remote ip "localhost:${port}")`).join(" ")})`,
    );
  }
  if (paths.denyKeychain) {
    lines.push(
      `(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.security.agent") (global-name "com.apple.securityd.xpc"))`,
    );
  }
  if (metadata.size > 0) {
    lines.push(
      `(allow file-read-metadata ${[...metadata]
        .toSorted()
        .map((path) => `(literal ${literal(path)})`)
        .join(" ")})`,
    );
  }
  const readRules = [
    ...paths.read.map((path) => `(subpath ${literal(path)})`),
    ...readFiles.map((path) => `(literal ${literal(path)})`),
  ];
  if (readRules.length > 0) lines.push(`(allow file-read* ${readRules.join(" ")})`);
  const writeRules = [
    ...paths.readWrite.map((path) => `(subpath ${literal(path)})`),
    ...prefixes.map((prefix) => `(regex #"^${escapeRegex(literal(prefix).slice(1, -1))}.*")`),
  ];
  if (writeRules.length > 0) lines.push(`(allow file-read* file-write* ${writeRules.join(" ")})`);
  if (paths.confineWrites) {
    lines.push(
      `(allow file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db"))`,
    );
  }
  const denied = paths.denyRead ?? [];
  if (denied.length > 0) {
    lines.push(
      `(deny file-read* file-write* ${denied.map((path) => `(subpath ${literal(path)})`).join(" ")})`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The tree a runtime binary needs to read. npm installs keep the CLI's native binaries in sibling
 * packages of the same scope, so the scope (or unscoped package) directory is the root; a standalone
 * binary needs only its own directory.
 */
export function runtimeInstallRoot(realBinaryPath: string): string {
  const marker = "/node_modules/";
  const index = realBinaryPath.indexOf(marker);
  if (index >= 0) {
    const base = realBinaryPath.slice(0, index + marker.length - 1);
    const [first, second] = realBinaryPath.slice(index + marker.length).split("/");
    if (first?.startsWith("@") && second !== undefined) return `${base}/${first}`;
    if (first) return `${base}/${first}`;
  }
  // macOS `.app` bundles keep resources and frameworks beside `Contents/MacOS/<binary>`.
  const macBundleMarker = ".app/Contents/MacOS/";
  const bundleIndex = realBinaryPath.indexOf(macBundleMarker);
  if (bundleIndex >= 0) {
    return realBinaryPath.slice(0, bundleIndex + ".app".length);
  }
  const slash = realBinaryPath.lastIndexOf("/");
  return slash > 0 ? realBinaryPath.slice(0, slash) : "/";
}

/** The interpreter a script's shebang names, resolving `/usr/bin/env <name>` to a PATH lookup. */
export function shebangInterpreter(
  firstLine: string,
): { readonly command: string; readonly onPath: boolean } | undefined {
  if (!firstLine.startsWith("#!")) return undefined;
  const parts = firstLine.slice(2).trim().split(/\s+/u);
  const [program, ...rest] = parts;
  if (!program) return undefined;
  if (program.endsWith("/env")) {
    const name = rest.find((part) => !part.startsWith("-"));
    return name ? { command: name, onPath: true } : undefined;
  }
  return { command: program, onPath: false };
}
