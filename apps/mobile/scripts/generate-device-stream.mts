import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  mobileModulePackage,
  mobileGeneratedModules,
} from "@t3tools/shared/mobileGeneratedModules";
import { build } from "vite-plus";

const mobileRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

async function generateWebViewScript(feature: string, name: string) {
  const stem = `${name.toLowerCase()}-stream`;
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      target: "es2022",
      minify: true,
      lib: {
        entry: NodePath.join(mobileRoot, "src/features", feature, `${stem}.browser.ts`),
        name: `T3${name}Stream`,
        formats: ["iife"],
      },
    },
  });
  const bundles = Array.isArray(result) ? result : [result];
  const chunk = bundles
    .flatMap((bundle) => ("output" in bundle ? bundle.output : []))
    .find((output) => output.type === "chunk");
  if (!chunk) throw new Error(`${name} build did not emit a script.`);
  await writeGeneratedModule(stem, chunk.code);
}

export async function writeGeneratedModule(stem: string, value: unknown) {
  if (!mobileGeneratedModules.some((name) => name === stem))
    throw new Error("Unknown generated mobile module");
  const root = NodePath.join(mobileRoot, ".generated", stem);
  for (const dir of [NodePath.dirname(root), root]) {
    await NodeFSP.mkdir(dir, { recursive: true });
    if (!(await NodeFSP.lstat(dir)).isDirectory())
      throw new Error(`Expected a directory at ${dir}`);
  }
  const script = `module.exports = ${JSON.stringify(value)};\n`;
  for (const [file, contents] of [
    ["index.js", script],
    ["package.json", mobileModulePackage(stem, new TextEncoder().encode(script))],
  ] as const) {
    const destination = NodePath.join(root, file);
    const stat = await NodeFSP.lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1))
      throw new Error(`Expected a regular file at ${destination}`);
    if (!stat || (await NodeFSP.readFile(destination, "utf8")) !== contents)
      await NodeFSP.writeFile(destination, contents);
  }
}

export const generateDeviceStreamScript = () => generateWebViewScript("devices", "Device");
export const generatePreviewStreamScript = () => generateWebViewScript("browser", "Preview");
