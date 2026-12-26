// Distributed inside the authenticated Club headless archive. No npm dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeEvents from "node:events";
import * as NodeTimersPromises from "node:timers/promises";

const [entry, ...args] = process.argv.slice(2);
const live = NodePath.dirname(NodePath.dirname(entry)),
  root = NodePath.dirname(live);
const previous = NodePath.join(root, "runtime.auto-prev");
const pending = NodePath.join(root, ".auto-switch");
const blocked = NodePath.join(root, ".auto-rejected");
const manifest = (dir) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "dist", "club-build.json"), "utf8"));
const remove = (dir) => NodeFS.rmSync(dir, { recursive: true, force: true });
const backup = NodePath.join(root, ".db-backup");
const databaseName = "statev2.sqlite";
const databaseSidecars = ["-wal", "-shm", "-journal"];
const databaseLockWaitMs = 5000;
// Manual installation can change owners. Recover the interrupted owner's database first.
if (args[0] === "--restore-only") {
  if (NodeFS.existsSync(pending)) await restore();
  process.exit(0);
}
const url = new URL(
  process.env.CLUB_HUB_URL.replace(/\/+$/, "") + "/api/hub/computers/runtime.tar.gz",
);
const auth = NodeFS.readFileSync(process.env.CLUB_HUB_TOKEN_FILE, "utf8").trim();
const request = (method, timeout = 120000) =>
  fetch(url, {
    method,
    headers: { authorization: "Bearer " + auth },
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
const sha = (res) => res.headers.get("x-club-runtime-sha256");
const run = NodeUtil.promisify(NodeChildProcess.execFile);
let child,
  registered = false,
  checking = false,
  stage = null,
  stopping = false,
  switching = false;
let timer;
function report(type, extra = {}) {
  if (child?.connected) child.send({ type, ...extra }, () => {});
}
function stop() {
  stopping = true;
  clearInterval(timer);
  clearTimeout(retry);
  if (child?.exitCode === null && !child.signalCode) child.kill();
  else if (!switching) process.exit(0);
}
let crashes = 0;
let retry;
function spawnServer() {
  registered = false;
  const build = manifest(live);
  const started = Date.now();
  const server = NodeChildProcess.fork(entry, args, {
    execArgv: [],
    env: {
      ...process.env,
      CLUB_HEADLESS_BUILD: build.sourceSha,
      CLUB_HEADLESS_SEQUENCE: String(build.sequence),
    },
    windowsHide: true,
  });
  child = server;
  server.on("exit", (code) => {
    if (child !== server || switching) return;
    if (stage) remove(stage.dir);
    registered = false;
    stage = null;
    if (stopping || code === 0) process.exit(0);
    if (Date.now() - started > 60000) crashes = 0;
    if (++crashes > 3) process.exit(code ?? 1);
    retry = setTimeout(spawnServer, 1000 * 2 ** (crashes - 1));
  });
  server.on("message", (message) => {
    if (child !== server || stopping) return;
    if (message?.type === "club-registered" && message.build === build.sourceSha) {
      registered = true;
      if (server.recovering) {
        report("club-failure", {
          reason: "Update failed. Restored the previous runtime.",
          target: server.recovering,
        });
        server.recovering = null;
      }
    }
    if (message?.type === "club-enabled") server.enabled = true;
    if (registered && server.enabled && !server.checked && !switching) {
      server.checked = true;
      void check();
    }
    if (message?.type === "club-cancel" && stage?.digest === message.digest && !switching) {
      NodeFS.writeFileSync(blocked, stage.digest);
      remove(stage.dir);
      stage = null;
    }
    if (message?.type === "club-idle" && stage?.digest === message.digest && !switching) {
      void activate(stage).catch((error) => {
        console.error("[club] Update recovery failed:", error.message);
        process.exit(1);
      });
    }
  });
}
function databaseDir(dataRel) {
  if (!/^data(?:\/owners\/[a-f0-9]{32})?$/.test(dataRel))
    throw new Error("Invalid database directory");
  return NodePath.join(root, dataRel, "userdata");
}

function syncPath(path, flags) {
  const fd = NodeFS.openSync(path, flags);
  try {
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

function syncDirectory(path) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The archived supervisor uses only Node built-ins.
  if (process.platform !== "win32") syncPath(path, "r");
}

async function prepareSwitch(digest) {
  const index = args.indexOf("--base-dir");
  if (index < 0 || !args[index + 1]) throw new Error("Missing database directory");
  const dataRel = NodePath.relative(root, args[index + 1])
    .split(NodePath.sep)
    .join("/");
  const source = NodePath.join(databaseDir(dataRel), databaseName);
  const files = [];
  remove(backup);
  if (NodeFS.existsSync(source)) {
    const resolved = NodeFS.realpathSync(source);
    const bytes = ["", ...databaseSidecars].reduce((sum, suffix) => {
      return sum + (NodeFS.statSync(resolved + suffix, { throwIfNoEntry: false })?.size ?? 0);
    }, 0);
    const space = NodeFS.statfsSync(root);
    if (space.bavail * space.bsize < 2 * bytes)
      throw new Error("Not enough space for database backup");
    NodeFS.mkdirSync(backup, { mode: 0o700 });
    const db = new NodeSqlite.DatabaseSync(resolved, { readOnly: true });
    const destination = NodePath.join(backup, databaseName);
    try {
      db.exec(`PRAGMA busy_timeout = ${databaseLockWaitMs}; BEGIN`);
      db.prepare("SELECT count(*) FROM sqlite_schema").get();
      await NodeSqlite.backup(db, destination);
    } finally {
      db.close();
    }
    syncPath(destination, "r+");
    syncDirectory(backup);
    files.push(databaseName);
  }

  // A pre-upgrade installer may still have a runtime-only recovery script.
  const recovery = NodePath.join(root, "club-supervisor.mjs");
  if (NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url)) !== NodePath.resolve(recovery)) {
    NodeFS.copyFileSync(NodeURL.fileURLToPath(import.meta.url), recovery + ".next");
    syncPath(recovery + ".next", "r+");
    NodeFS.renameSync(recovery + ".next", recovery);
  }
  syncDirectory(root);
  NodeFS.writeFileSync(pending + ".next", JSON.stringify({ digest, dataRel, files }), {
    flush: true,
  });
  NodeFS.renameSync(pending + ".next", pending);
  syncDirectory(root);
}

function clearBackup() {
  try {
    remove(backup);
  } catch {
    console.warn("[club] Could not remove the previous database backup.");
  }
}

// Keep the switch marker and snapshot when a connection still owns SQLite's files.
async function lockDatabaseForRestore(path) {
  const deadline = Date.now() + databaseLockWaitMs;
  for (;;) {
    let db;
    let locked = false;
    let busy;
    try {
      db = new NodeSqlite.DatabaseSync(path);
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, deadline - Date.now())}`);
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode === "delete") {
        db.exec("BEGIN EXCLUSIVE");
        locked = true;
        return db;
      }
    } catch (error) {
      if (error.errcode === 26) return undefined; // SQLITE_NOTADB, including a partial restore.
      if (![5, 6].includes(error.errcode & 0xff)) throw error;
      busy = error;
    } finally {
      if (!locked) db?.close();
    }
    if (Date.now() >= deadline)
      throw new Error("Database is busy during update recovery", { cause: busy });
    await NodeTimersPromises.setTimeout(100);
  }
}

function clearSwitch() {
  NodeFS.rmSync(pending, { force: true });
  syncDirectory(root);
  clearBackup();
}

async function restore() {
  const record = NodeFS.readFileSync(pending, "utf8");
  // Older runtime-only switches stored a bare digest.
  if (record.startsWith("{")) {
    const { dataRel, files } = JSON.parse(record);
    const dir = databaseDir(dataRel);
    const path = NodePath.join(dir, databaseName);
    const target = NodeFS.existsSync(path) ? NodeFS.realpathSync(path) : path;
    const source = NodePath.join(backup, databaseName);
    const hasMain = files.includes(databaseName);
    const hasWal = files.includes(databaseName + "-wal");
    // Verify the required files before opening the trial database for recovery.
    if (hasMain || hasWal) NodeFS.accessSync(source, NodeFS.constants.R_OK);
    if (hasWal) NodeFS.accessSync(source + "-wal", NodeFS.constants.R_OK);
    if (hasMain || NodeFS.existsSync(dir)) {
      const lock = await lockDatabaseForRestore(target);
      let main;
      try {
        for (const base of new Set([path, target])) {
          for (const suffix of databaseSidecars) NodeFS.rmSync(base + suffix, { force: true });
        }
        if (hasMain) {
          // Keep our descriptor open while SQLite holds the exclusive lock.
          main = await NodeFSP.open(target, "w");
          if (hasWal) {
            NodeFS.copyFileSync(source + "-wal", target + "-wal");
            syncPath(target + "-wal", "r+");
          }
          // Publish SQLite's signature after the body is durable, so an interrupted
          // restore can retry without SQLite trying to open a partially copied database.
          const saved = await NodeFSP.open(source, "r");
          try {
            const signature = Buffer.alloc(16);
            const { bytesRead } = await saved.read(signature, 0, signature.length, 0);
            await main.writeFile(Buffer.alloc(bytesRead));
            for await (const chunk of saved.createReadStream({
              start: bytesRead,
              autoClose: false,
            })) {
              await main.writeFile(chunk);
            }
            await main.sync();
            const { bytesWritten } = await main.write(signature, 0, bytesRead, 0);
            if (bytesWritten !== bytesRead) throw new Error("Incomplete database signature write");
            await main.sync();
          } finally {
            await saved.close();
          }
        } else {
          NodeFS.rmSync(target, { force: true });
        }
        syncDirectory(NodePath.dirname(target));
        if (dir !== NodePath.dirname(target)) syncDirectory(dir);
      } finally {
        try {
          lock?.close();
        } finally {
          await main?.close();
        }
      }
    }
  }
  if (NodeFS.existsSync(previous)) {
    remove(live);
    NodeFS.renameSync(previous, live);
  }
  syncDirectory(root);
  clearSwitch();
}
async function waitForExit(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = NodeEvents.once(server, "exit");
  server.kill();
  const timeout = setTimeout(() => server.kill("SIGKILL"), 30000);
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
}
async function activate(candidate) {
  switching = true;
  try {
    // Waiting for running tasks may have taken hours. Do not install a withdrawn
    // release, or proceed after this node's credential has been revoked.
    const approved = await request("HEAD", 10000).then(
      (response) => response.ok && sha(response) === candidate.digest,
      () => false,
    );
    if (!approved || stopping) {
      report("club-aborted", {
        reason: "The update is no longer available.",
        target: "#" + candidate.build.sequence,
      });
      remove(candidate.dir);
      return;
    }
    // Nothing else can enter the old server after its idle reservation.
    remove(previous);
    await waitForExit(child);
    if (stopping) return;
    await prepareSwitch(candidate.digest);
    if (stopping) {
      clearSwitch();
      remove(candidate.dir);
      return;
    }
    NodeFS.renameSync(live, previous);
    NodeFS.renameSync(candidate.dir, live);
    spawnServer();
    const deadline = Date.now() + 60000;
    const waiting = () =>
      !registered &&
      child.exitCode === null &&
      !child.signalCode &&
      Date.now() < deadline &&
      !stopping;
    while (waiting()) await NodeTimersPromises.setTimeout(250);
    if (!registered || stopping || child.exitCode !== null || child.signalCode)
      throw new Error("Hub registration failed");
    NodeFS.writeFileSync(NodePath.join(live, ".hub-confirmed"), "confirmed\n");
    clearSwitch();
    console.log("[club] Updated", candidate.build.sourceSha);
  } catch (error) {
    console.error("[club] Update failed:", error.message);
    await waitForExit(child);
    const attempted = NodeFS.existsSync(pending);
    if (attempted) await restore();
    else clearBackup();
    remove(candidate.dir);
    if (!stopping) {
      if (attempted) NodeFS.writeFileSync(blocked, candidate.digest);
      spawnServer();
      // A transient backup failure should retry on the next scheduled check,
      // not recursively download the same release on every recovery startup.
      child.checked = true;
      child.recovering = "#" + candidate.build.sequence;
    }
  } finally {
    switching = false;
    stage = null;
    if (stopping) process.exit(0);
    if (child.exitCode !== null || child.signalCode) process.exit(1);
  }
}
async function check() {
  if (stopping || switching || checking || stage || !registered || !child.enabled) return;
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    return;
  checking = true;
  let dir;
  const owner = child;
  try {
    const head = await request("HEAD");
    const digest = sha(head);
    if (!head.ok || !digest || !/^[a-f0-9]{64}$/.test(digest))
      throw new Error("Invalid runtime manifest");
    const stamp = NodePath.join(live, ".archive-sha256");
    if (
      (NodeFS.existsSync(stamp) && digest === NodeFS.readFileSync(stamp, "utf8").trim()) ||
      (NodeFS.existsSync(blocked) && NodeFS.readFileSync(blocked, "utf8").trim() === digest)
    )
      return;
    const metadata = head.headers.get("x-club-runtime-build");
    if (!metadata) return;
    const next = JSON.parse(metadata);
    const current = manifest(live);
    if (!Number.isSafeInteger(next.sequence) || !/^[0-9a-f]{40}$/.test(next.sourceSha))
      throw new Error("Invalid runtime build");
    if (next.sequence <= current.sequence || next.sourceSha === current.sourceSha) {
      report("club-current");
      return;
    }
    if (stopping || child !== owner || !registered) return;
    dir = NodeFS.mkdtempSync(NodePath.join(root, ".club-stage-"));
    report("club-downloading", { target: "#" + next.sequence });
    const response = await request("GET");
    if (!response.ok || sha(response) !== digest)
      throw new Error("Runtime changed during download");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== digest) {
      NodeFS.writeFileSync(blocked, digest);
      throw new Error("Invalid archive checksum");
    }
    const archive = NodePath.join(dir, "archive.tgz");
    NodeFS.writeFileSync(archive, bytes);
    const options = {
      cwd: dir,
      timeout: 300000,
      windowsHide: true,
      env: { ...process.env, CLUB_HUB_TOKEN_FILE: undefined },
    };
    await run("tar", ["-xzf", archive], options);
    NodeFS.rmSync(archive);
    const build = manifest(dir);
    if (build.sequence !== next.sequence || build.sourceSha !== next.sourceSha)
      throw new Error("Runtime metadata changed during download");
    const bin = NodePath.dirname(process.execPath);
    const sibling = NodePath.join(bin, NodePath.sep === "\\" ? "npm.cmd" : "npm");
    const npm = NodeFS.existsSync(sibling) ? sibling : "npm";
    options.env.PATH = [bin, process.env.PATH].filter(Boolean).join(NodePath.delimiter);
    const npmArgs = [
      "install",
      "--omit=dev",
      "--engine-strict=false",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
    ];
    if (NodePath.sep === "\\") await run("cmd.exe", ["/d", "/c", npm, ...npmArgs], options);
    else await run(npm, npmArgs, options);
    await run(process.execPath, ["apply-overlays.mjs"], options);
    await run(process.execPath, ["--check", "dist/bin.mjs"], options);
    await run(process.execPath, ["--check", "dist/club-supervisor.mjs"], options);
    NodeFS.writeFileSync(NodePath.join(dir, ".archive-sha256"), digest);
    const finalHead = await request("HEAD");
    if (!finalHead.ok || sha(finalHead) !== digest)
      throw new Error("Runtime changed during staging");
    if (stopping || child !== owner || !registered) return;
    stage = { dir, digest, build };
    report("club-staged", { target: "#" + build.sequence, digest });
  } catch (error) {
    // Never log subprocess arguments, headers, or npm output.
    const reason = error.code ? "Runtime preparation failed (" + error.code + ")" : error.message;
    console.warn("[club]", reason);
    report("club-failure", { target: "Club", reason });
  } finally {
    if (dir && dir !== stage?.dir) remove(dir);
    checking = false;
  }
}
// The installer keeps a recovery copy outside runtime. After recovery always
// load the supervisor shipped with the active runtime, including on Windows.
if (NodeFS.existsSync(pending)) await restore();
const activeSupervisor = NodePath.join(live, "dist", "club-supervisor.mjs");
let delegated = false;
if (
  NodeFS.existsSync(activeSupervisor) &&
  NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url)) !==
    NodeFS.realpathSync(activeSupervisor)
) {
  try {
    await import(NodeURL.pathToFileURL(activeSupervisor).href);
    delegated = true;
  } catch {
    console.error("[club] Could not load the installed supervisor. Starting the recovery copy.");
  }
}
if (!delegated) {
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  spawnServer();
  timer = setInterval(() => void check(), 15 * 60 * 1000);
}
