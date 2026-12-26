import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { ensureNativeArtifacts } from "./ensure-native-artifacts.mjs";

const directories: string[] = [];
const contents = Buffer.from("pinned native archive\n");

async function fixture() {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "club-native-artifacts-"));
  directories.push(directory);
  const artifact = {
    path: "Vendor/libghostty/native.a",
    sizeBytes: contents.length,
    sha256: NodeCrypto.createHash("sha256").update(contents).digest("hex"),
  };
  const manifest = {
    version: 1,
    source: {
      repository: "pingdotgg/t3code",
      commit: "a21b43fc70fe1c835dc817cb0281befbea95a58c",
    },
    artifacts: [artifact],
  };
  return { directory, manifest, target: NodePath.join(directory, artifact.path) };
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => NodeFSP.rm(directory, { recursive: true })),
  );
});

it("已有文件校验通过后不下载，校验不符时拒绝替换", async () => {
  const input = await fixture();
  await NodeFSP.mkdir(NodePath.dirname(input.target), { recursive: true });
  await NodeFSP.writeFile(input.target, contents);
  const fetchArtifact = vi.fn();
  await ensureNativeArtifacts({ ...input, fetchArtifact });
  expect(fetchArtifact).not.toHaveBeenCalled();

  const tampered = Buffer.alloc(contents.length, "x");
  await NodeFSP.writeFile(input.target, tampered);
  await expect(ensureNativeArtifacts({ ...input, fetchArtifact })).rejects.toThrow("SHA256");
  expect(await NodeFSP.readFile(input.target)).toEqual(tampered);
  expect(fetchArtifact).not.toHaveBeenCalled();
});

it("下载仅在完整校验后原子发布，并发确保也只留下合法目标", async () => {
  const input = await fixture();
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let began!: () => void;
  const beginning = new Promise<void>((resolve) => {
    began = resolve;
  });
  const fetchArtifact = vi.fn<typeof fetch>(async () => {
    began();
    return new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array(contents.subarray(0, 4)));
          await finished;
          controller.enqueue(new Uint8Array(contents.subarray(4)));
          controller.close();
        },
      }),
    );
  });
  const pending = Promise.all([
    ensureNativeArtifacts({ ...input, fetchArtifact }),
    ensureNativeArtifacts({ ...input, fetchArtifact }),
  ]);
  try {
    await beginning;
    await vi.waitFor(async () => {
      const temporaryDirectories = await NodeFSP.readdir(NodePath.dirname(input.target));
      expect(temporaryDirectories).toHaveLength(2);
      for (const temporary of temporaryDirectories) {
        expect(
          await NodeFSP.readFile(
            NodePath.join(NodePath.dirname(input.target), temporary, "artifact"),
          ),
        ).toEqual(contents.subarray(0, 4));
      }
    });
    await expect(NodeFSP.readFile(input.target)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    finish();
  }
  await pending;
  expect(await NodeFSP.readFile(input.target)).toEqual(contents);
  expect(await NodeFSP.readdir(NodePath.dirname(input.target))).toEqual(["native.a"]);
  for (const [url, options] of fetchArtifact.mock.calls) {
    expect(String(url)).toBe(
      "https://raw.githubusercontent.com/pingdotgg/t3code/a21b43fc70fe1c835dc817cb0281befbea95a58c/apps/mobile/modules/t3-terminal/Vendor/libghostty/native.a",
    );
    expect(options?.redirect).toBe("error");
  }
});

it.each(["truncated", "hash", "oversized", "stream", "http"])(
  "拒绝不完整或不可信下载并清理临时文件：%s",
  async (failure) => {
    const input = await fixture();
    const fetchArtifact = async () => {
      if (failure === "http") return new Response("unavailable", { status: 503 });
      if (failure === "truncated") return new Response("short");
      if (failure === "hash") return new Response("x".repeat(contents.length));
      if (failure === "oversized") return new Response("x".repeat(contents.length + 1));
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(contents.subarray(0, 4)));
            controller.error(new Error("connection lost"));
          },
        }),
      );
    };
    await expect(ensureNativeArtifacts({ ...input, fetchArtifact })).rejects.toThrow();
    await expect(NodeFSP.readFile(input.target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await NodeFSP.readdir(NodePath.dirname(input.target))).toEqual([]);
  },
);

it("命令行遇到校验错误返回非零退出码", async () => {
  const input = await fixture();
  const scripts = NodePath.join(input.directory, "scripts");
  await NodeFSP.mkdir(scripts);
  await NodeFSP.copyFile(
    new URL("./ensure-native-artifacts.mjs", import.meta.url),
    NodePath.join(scripts, "ensure.mjs"),
  );
  await NodeFSP.writeFile(
    NodePath.join(input.directory, "native-artifacts.json"),
    JSON.stringify(input.manifest),
  );
  await NodeFSP.mkdir(NodePath.dirname(input.target), { recursive: true });
  await NodeFSP.writeFile(input.target, "partial");
  await expect(
    NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [
      NodePath.join(scripts, "ensure.mjs"),
    ]),
  ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("原生依赖不完整") });
});
