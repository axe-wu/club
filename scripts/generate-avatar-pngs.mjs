#!/usr/bin/env node
// 将 apps/web/public/avatars/v1 下的内置 SVG 头像预生成为 128x128 静态 PNG，
// 供 iOS Communication Notifications (NSE)、桌面端系统通知与后续 Android MessagingStyle 复用。
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const avatarsRoot = NodePath.join(repoRoot, "apps", "web", "public", "avatars", "v1");
const SIZE = 128;

function collectSvgs(dir) {
  const results = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSvgs(full));
    } else if (entry.isFile() && entry.name.endsWith(".svg")) {
      results.push(full);
    }
  }
  return results.sort();
}

const svgs = collectSvgs(avatarsRoot);
if (svgs.length === 0) {
  console.error(`No SVG avatars found under ${avatarsRoot}`);
  process.exit(1);
}

let totalBytes = 0;
for (const svgPath of svgs) {
  const pngPath = svgPath.replace(/\.svg$/i, ".png");
  const result = NodeChildProcess.spawnSync(
    "rsvg-convert",
    ["-w", String(SIZE), "-h", String(SIZE), svgPath, "-o", pngPath],
    { stdio: "inherit" },
  );
  if (result.status !== 0) {
    console.error(`rsvg-convert failed for ${svgPath}`);
    process.exit(result.status ?? 1);
  }
  totalBytes += NodeFS.statSync(pngPath).size;
}

console.log(
  `Generated ${svgs.length} PNG avatars (${SIZE}x${SIZE}), total ${(totalBytes / 1024 / 1024).toFixed(2)} MiB.`,
);
