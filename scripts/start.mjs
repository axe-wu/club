import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const manifest = JSON.parse(NodeFS.readFileSync("package.json", "utf8"));
const env = { ...process.env };
const service = process.argv.includes("--hub");
// oxlint-disable-next-line t3code/no-global-process-runtime -- This bootstrap runs before workspace dependencies exist.
const platform = NodeOS.platform();
// oxlint-disable-next-line t3code/no-global-process-runtime -- The dependency cache contains native binaries.
const arch = NodeOS.arch();
const windows = platform === "win32";
const fingerprint = (...data) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
function run(command, args, quiet = false) {
  const child = NodeChildProcess.spawnSync(command, args, {
    cwd: root,
    env,
    stdio: quiet ? ["inherit", "pipe", "pipe"] : "inherit",
    maxBuffer: 32 * 1024 * 1024,
    shell: windows && command !== process.execPath,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    if (quiet) {
      for (const output of [child.stdout, child.stderr]) {
        if (output?.length)
          console.error(output.toString().trim().split("\n").slice(-40).join("\n"));
      }
    }
    process.exit(child.status ?? 1);
  }
}
// A current npm is enough to launch from source. Keep the toolchain local to this command.
if (process.versions.node !== manifest.engines.node) {
  if (+process.versions.node.split(".")[0] < 20) {
    console.error("Install Node.js 20 or newer from https://nodejs.org/ and try npm start again.");
    process.exit(1);
  }
  console.log("Preparing Node.js " + manifest.engines.node + "…");
  run("npx", [
    "--yes",
    "--package=node@" + manifest.engines.node,
    "--",
    "node",
    "scripts/start.mjs",
    ...(service ? ["--hub"] : []),
    ...(process.argv.includes("--rebuild") ? ["--rebuild"] : []),
  ]);
  process.exit(0);
}
const local = NodeFS.existsSync(".env")
  ? NodeUtil.parseEnv(NodeFS.readFileSync(".env", "utf8"))
  : {};
let havePnpm;
function pnpm(...args) {
  havePnpm ??=
    NodeChildProcess.spawnSync("pnpm", ["--version"], { env, shell: windows, stdio: "pipe" })
      .stdout?.toString()
      .trim() === manifest.packageManager.split("@")[1];
  const quiet = args.includes("build:desktop");
  if (havePnpm) run("pnpm", args, quiet);
  else run("npx", ["--yes", manifest.packageManager, ...args], quiet);
}
const hub = local.CLUB_HUB_URL?.trim() || "";
const { resolveClubWebUrl } = await import("../packages/shared/src/url.ts");
const web = service ? "" : resolveClubWebUrl(local.CLUB_WEB_URL);
if (!service && hub) {
  const url = URL.parse(hub);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  ) {
    console.error(
      "CLUB_HUB_URL must be an HTTPS service URL. Local testing accepts HTTP on localhost.",
    );
    process.exit(1);
  }
}
for (const key of Object.keys(env)) {
  if (
    /^(HUB_|POSTGRES_|CLUB_|T3CODE_|T3_|ELECTRON_RUN_AS_NODE|VITE_|EXPO_PUBLIC_CLUB_|DATABASE_URL$)/.test(
      key,
    )
  )
    delete env[key];
}
if (!service) {
  const { resolveClubHome } = await import("./lib/club-home.ts");
  const home = local.CLUB_HOME?.trim() || process.env.CLUB_HOME?.trim();
  env.T3CODE_HOME = resolveClubHome(home, hub);
  env.T3CODE_DESKTOP_USER_DATA_DIR = NodePath.join(env.T3CODE_HOME, "browser");
}
env.T3CODE_DEV_SEED = "0";
env.T3CODE_TELEMETRY_ENABLED = "false";
env.CLUB_HUB_URL = hub;
env.CLUB_WEB_URL = web;
const lock = fingerprint(
  NodeFS.readFileSync("pnpm-lock.yaml", "utf8"),
  process.version,
  platform,
  arch,
);
const marker = service ? "node_modules/.club-hub-runtime-install" : "node_modules/.club-install";
if (
  !NodeFS.existsSync(marker) ||
  NodeFS.readFileSync(marker, "utf8") !== lock ||
  !NodeFS.existsSync("node_modules/.bin/vp")
) {
  console.log("Installing Club dependencies…");
  const packages = service
    ? ["@t3tools/hub...", "t3..."]
    : ["@t3tools/desktop...", "t3...", "@t3tools/scripts..."];
  pnpm(
    ...["club-workspace", ...packages].flatMap((name) => ["--filter", name]),
    "install",
    "--frozen-lockfile",
  );
  NodeFS.writeFileSync(marker, lock);
}
const revision =
  NodeChildProcess.spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout?.trim() ??
  "";
if (service) {
  if (!NodeFS.existsSync("apps/hub/.env")) {
    console.error(
      "Set HUB_DATABASE_URL and HUB_INVITE_CODE in apps/hub/.env first. See docs/self-hosting.md.",
    );
    process.exit(1);
  }
  const config = NodeUtil.parseEnv(NodeFS.readFileSync("apps/hub/.env", "utf8"));
  const stamp = "node_modules/.club-headless-build";
  const build = fingerprint(lock, revision);
  if (
    !config.HUB_HEADLESS_RUNTIME_ARCHIVE?.trim() &&
    (!NodeFS.existsSync("apps/hub/dist/club-server.tar.gz") ||
      !NodeFS.existsSync(stamp) ||
      NodeFS.readFileSync(stamp, "utf8") !== build ||
      process.argv.includes("--rebuild"))
  ) {
    console.log("Building the Club runtime for remote machines…");
    run(process.execPath, ["scripts/build-headless-runtime.mjs"], true);
    NodeFS.writeFileSync(stamp, build);
  }
  run(process.execPath, ["--env-file=apps/hub/.env", "apps/hub/src/bin.ts"]);
} else {
  const build = fingerprint(lock, revision, hub, web);
  const stamp = "node_modules/.club-build";
  if (
    !NodeFS.existsSync(stamp) ||
    NodeFS.readFileSync(stamp, "utf8") !== build ||
    !NodeFS.existsSync("apps/server/dist/client/index.html") ||
    !NodeFS.existsSync("apps/server/dist/bin.mjs") ||
    !NodeFS.existsSync("apps/desktop/dist-electron/main.cjs") ||
    process.argv.includes("--rebuild")
  ) {
    console.log("Building Club…");
    pnpm("run", "build:desktop");
    NodeFS.writeFileSync(stamp, build);
  }
  NodeFS.mkdirSync(env.T3CODE_HOME, { recursive: true, mode: 0o700 });
  console.log(hub ? "Club · " + hub : "Club · Local");
  run(process.execPath, ["apps/desktop/scripts/start-electron.mjs"]);
}
