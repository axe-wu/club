import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeProcess from "node:process";

const { values } = NodeUtil.parseArgs({
  options: {
    output: { type: "string" },
    arch: { type: "string", default: NodeProcess.arch },
    reuse: { type: "boolean" },
  },
});
const root = NodePath.resolve(import.meta.dirname, "../../../native/windows-snap-uia");
const dll = "t3_windows_snap_uia.dll";

function compile(arch, dir) {
  const vswhere = NodePath.join(
    NodeProcess.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio/Installer/vswhere.exe",
  );
  const component = arch === "arm64" ? "ARM64" : "x86.x64";
  const install = NodeChildProcess.execFileSync(
    vswhere,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools." + component,
      "-property",
      "installationPath",
      "-utf8",
    ],
    { encoding: "utf8" },
  ).trim();
  if (!install)
    throw new Error("Windows Snap UIA requires Visual Studio C++ Build Tools for " + arch);
  const vcvars = NodePath.join(install, "VC/Auxiliary/Build/vcvarsall.bat");
  const host = NodeProcess.arch === "arm64" ? "arm64" : "amd64";
  const target = arch === "arm64" ? "arm64" : "amd64";
  const args = host === target ? host : host + "_" + target;
  NodeFS.writeFileSync(
    NodePath.join(dir, "build.cmd"),
    [
      "@echo off",
      'call "%SNAP_VCVARS%" ' + args + " || exit /b 1",
      'cl.exe /nologo /O2 /MT /LD /std:c++17 /EHsc /W4 /WX /DUNICODE /D_UNICODE "%SNAP_SOURCE%" /link /OUT:' +
        dll +
        " ole32.lib oleaut32.lib user32.lib",
    ].join("\r\n"),
  );
  NodeChildProcess.execFileSync("cmd.exe", ["/d", "/c", "build.cmd"], {
    cwd: dir,
    stdio: "inherit",
    env: {
      ...NodeProcess.env,
      SNAP_VCVARS: vcvars,
      SNAP_SOURCE: NodePath.join(root, "win_uia.cpp"),
    },
  });
}

function build(arch) {
  const machine = { x64: 0x8664, arm64: 0xaa64 }[arch];
  if (!machine) throw new Error("Unsupported Windows architecture: " + arch);
  const prebuilt = NodePath.join(root, "build", arch, dll);
  const output = NodePath.resolve(values.output ?? prebuilt);
  const matches = (file) => {
    const data = NodeFS.readFileSync(file);
    if (data.length < 64 || data.readUInt16LE(0) !== 0x5a4d) return false;
    const pe = data.readUInt32LE(60);
    return (
      pe + 6 <= data.length &&
      data.readUInt32LE(pe) === 0x4550 &&
      data.readUInt16LE(pe + 4) === machine
    );
  };
  if (
    !values.reuse &&
    NodeFS.existsSync(output) &&
    matches(output) &&
    [
      import.meta.filename,
      NodePath.join(root, "win_uia.cpp"),
      NodePath.join(root, "logic.hpp"),
    ].every((file) => NodeFS.statSync(file).mtimeMs <= NodeFS.statSync(output).mtimeMs)
  )
    return;
  const parent = NodePath.dirname(output);
  NodeFS.mkdirSync(parent, { recursive: true });
  const dir = NodeFS.mkdtempSync(NodePath.join(parent, ".snap-"));
  try {
    const temp = NodePath.join(dir, dll);
    if (values.reuse) NodeFS.copyFileSync(prebuilt, temp);
    else compile(arch, dir);
    if (!matches(temp)) throw new Error("Invalid Windows Snap UIA DLL for " + arch);
    NodeFS.renameSync(temp, output);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
if (NodeProcess.platform === "win32") build(values.arch);
