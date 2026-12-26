import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";

const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const server = NodePath.join(root, "apps/server");
const output = NodePath.join(root, "apps/hub/dist");
NodeFS.mkdirSync(output, { recursive: true });
const stage = NodeFS.mkdtempSync(NodePath.join(output, "runtime-"));

try {
  // Keep the desktop's dist/client intact. A headless machine needs only the server.
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.join(server, "node_modules/vite-plus/bin/vp"),
      "pack",
      "--out-dir",
      NodePath.join(stage, "dist"),
      "--no-sourcemap",
    ],
    { cwd: server, env: { ...process.env, CLUB_HEADLESS_BUILD: "1" }, stdio: "inherit" },
  );
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(server, "package.json"), "utf8"));
  const dependencies = selectCliRuntimeExternalDependencies(manifest.dependencies);
  // The target selects native binaries for its own OS. Pin direct dependencies to the build's lockfile.
  for (const name of Object.keys(dependencies)) {
    const file = NodePath.join(server, "node_modules", name, "package.json");
    dependencies[name] = JSON.parse(NodeFS.readFileSync(file, "utf8")).version;
  }
  NodeFS.writeFileSync(
    NodePath.join(stage, "package.json"),
    JSON.stringify({ private: true, type: "module", version: manifest.version, dependencies }),
  );
  for (const file of ["LICENSE", "NOTICE"])
    NodeFS.copyFileSync(NodePath.join(root, file), NodePath.join(stage, file));

  // npm on the receiving machine does not apply the workspace's pnpm patches.
  for (const file of [
    "@ff-labs/fff-node/package.json",
    "@ff-labs/fff-node/dist/index.js",
    "node-pty/lib/windowsConoutConnection.js",
    "node-pty/lib/windowsPtyAgent.js",
  ]) {
    const target = NodePath.join(stage, "overlays", file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(server, "node_modules", file), target);
  }
  NodeFS.writeFileSync(
    NodePath.join(stage, "apply-overlays.mjs"),
    'import { cpSync } from "node:fs";\ncpSync(new URL("./overlays", import.meta.url), new URL("./node_modules", import.meta.url), { recursive: true });\n',
  );
  NodeChildProcess.execFileSync(process.execPath, [
    "--check",
    NodePath.join(stage, "dist/bin.mjs"),
  ]);
  const archive = NodePath.join(stage, "club-server.tar.gz");
  NodeChildProcess.execFileSync(
    "tar",
    [
      "-czf",
      archive,
      "-C",
      stage,
      "dist",
      "package.json",
      "overlays",
      "apply-overlays.mjs",
      "LICENSE",
      "NOTICE",
    ],
    {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    },
  );
  NodeFS.renameSync(archive, NodePath.join(output, "club-server.tar.gz"));
} finally {
  NodeFS.rmSync(stage, { recursive: true, force: true });
}
