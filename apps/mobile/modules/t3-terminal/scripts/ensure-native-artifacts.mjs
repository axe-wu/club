import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeURL from "node:url";

const moduleDirectory = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const sourceDirectory = "apps/mobile/modules/t3-terminal/";

function assertArtifact(artifact, directory) {
  if (
    typeof artifact.path !== "string" ||
    artifact.path.includes("\\") ||
    !Number.isSafeInteger(artifact.sizeBytes) ||
    artifact.sizeBytes <= 0 ||
    !/^[a-f0-9]{64}$/.test(artifact.sha256)
  ) {
    throw new Error("原生依赖清单中的文件信息无效");
  }
  const target = NodePath.resolve(directory, artifact.path);
  const relative = NodePath.relative(directory, target);
  if (
    NodePath.isAbsolute(artifact.path) ||
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relative)
  ) {
    throw new Error(`原生依赖路径越界：${artifact.path}`);
  }
  return target;
}

function assertContents(artifact, size, digest) {
  if (size !== artifact.sizeBytes || digest !== artifact.sha256) {
    throw new Error(`原生依赖大小或 SHA256 不匹配：${artifact.path}`);
  }
}

async function hasVerifiedArtifact(target, artifact) {
  let stat;
  try {
    stat = await NodeFSP.lstat(target);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (!stat.isFile() || stat.size !== artifact.sizeBytes) {
    throw new Error(`现有原生依赖不完整：${artifact.path}`);
  }
  const hash = NodeCrypto.createHash("sha256");
  let size = 0;
  for await (const chunk of NodeFS.createReadStream(target)) {
    hash.update(chunk);
    size += chunk.length;
  }
  assertContents(artifact, size, hash.digest("hex"));
  return true;
}

export async function ensureNativeArtifacts({
  directory = moduleDirectory,
  manifest,
  fetchArtifact = globalThis.fetch,
} = {}) {
  manifest ??= JSON.parse(
    await NodeFSP.readFile(NodePath.join(directory, "native-artifacts.json"), "utf8"),
  );
  if (
    manifest.version !== 1 ||
    manifest.source?.repository !== "pingdotgg/t3code" ||
    !/^[a-f0-9]{40}$/.test(manifest.source?.commit) ||
    !Array.isArray(manifest.artifacts)
  ) {
    throw new Error("原生依赖必须固定官方仓库及完整提交 SHA");
  }
  for (const artifact of manifest.artifacts) {
    const target = assertArtifact(artifact, directory);
    if (await hasVerifiedArtifact(target, artifact)) continue;
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    // 同目录保证 rename 原子落盘；并发调用各自校验自己的临时文件。
    const temporaryDirectory = await NodeFSP.mkdtemp(
      NodePath.join(NodePath.dirname(target), ".native-artifact-"),
    );
    try {
      const source = new URL(
        `${manifest.source.repository}/${manifest.source.commit}/${sourceDirectory}${artifact.path}`,
        "https://raw.githubusercontent.com/",
      );
      const response = await fetchArtifact(source, {
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok || response.body === null) {
        throw new Error(`下载原生依赖失败（HTTP ${response.status}）：${artifact.path}`);
      }
      const hash = NodeCrypto.createHash("sha256");
      let size = 0;
      const verify = new NodeStream.Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > artifact.sizeBytes) {
            callback(new Error(`原生依赖超过清单大小：${artifact.path}`));
            return;
          }
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      const temporaryFile = NodePath.join(temporaryDirectory, "artifact");
      await NodeStreamPromises.pipeline(
        NodeStream.Readable.fromWeb(response.body),
        verify,
        NodeFS.createWriteStream(temporaryFile, { flags: "wx", mode: 0o644 }),
      );
      assertContents(artifact, size, hash.digest("hex"));
      await NodeFSP.rename(temporaryFile, target);
    } finally {
      await NodeFSP.rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
}

if (
  process.argv[1] &&
  NodeURL.fileURLToPath(import.meta.url) === NodeFS.realpathSync(process.argv[1])
) {
  ensureNativeArtifacts().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
