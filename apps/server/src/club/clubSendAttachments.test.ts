// @effect-diagnostics nodeBuiltinImport:off -- 附件校验单测读写本地临时文件。
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { defaultClubSendAllowedRoots, resolveClubSendAttachments } from "./clubSendAttachments.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "club-send-att-") {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("resolveClubSendAttachments", () => {
  it("校验授权目录内显式传入的图片与安全文档，识别 MIME 并按真实路径去重", async () => {
    const workspace = await makeTempDir("club-send-ws-");
    const imgPath = NodePath.join(workspace, "compare.png");
    const pdfPath = NodePath.join(workspace, "report.pdf");
    await NodeFSP.writeFile(imgPath, PNG);
    await NodeFSP.writeFile(pdfPath, Buffer.from("%PDF-1.4\n"));
    const realImg = await NodeFSP.realpath(imgPath);
    const realPdf = await NodeFSP.realpath(pdfPath);

    const result = await resolveClubSendAttachments({
      text: "请查收截图和报告",
      attachments: [imgPath, NodeURL.pathToFileURL(imgPath).href, pdfPath],
      allowedRoots: [workspace],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toBe("请查收截图和报告");
    expect(result.attachments).toEqual([
      { path: realImg, name: "compare.png", mimeType: "image/png" },
      { path: realPdf, name: "report.pdf", mimeType: "application/pdf" },
    ]);
  });

  it("自动提取授权目录内的本机 Markdown 图片并脱敏主目录路径，禁止自动提取时只脱敏不附带", async () => {
    const fakeHome = await makeTempDir("club-send-home-");
    const workspace = NodePath.join(fakeHome, "project");
    await NodeFSP.mkdir(workspace, { recursive: true });
    const shotPath = NodePath.join(workspace, "before-after.png");
    await NodeFSP.writeFile(shotPath, PNG);
    const realShot = await NodeFSP.realpath(shotPath);

    const extracted = await resolveClubSendAttachments({
      text: `对比图如下：\n![对比图](${shotPath})`,
      allowedRoots: [workspace],
      homeDir: fakeHome,
    });
    expect(extracted.ok).toBe(true);
    if (!extracted.ok) return;
    expect(extracted.text).toBe("对比图如下：\n");
    expect(extracted.attachments).toEqual([
      { path: realShot, name: "before-after.png", mimeType: "image/png" },
    ]);

    const disabled = await resolveClubSendAttachments({
      text: `对比图如下：\n![对比图](${shotPath})`,
      allowedRoots: [workspace],
      allowAutoExtract: false,
      homeDir: fakeHome,
    });
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;
    expect(disabled.attachments).toEqual([]);
  });

  it("拒绝相对路径、不存在文件、空文件、非授权目录及符号链接逃逸", async () => {
    const workspace = await makeTempDir("club-send-ws-");
    const outside = await makeTempDir("club-send-out-");
    const emptyPath = NodePath.join(workspace, "empty.png");
    const outsideImg = NodePath.join(outside, "private.png");
    const escapeLink = NodePath.join(workspace, "escape.png");
    await NodeFSP.writeFile(emptyPath, Buffer.alloc(0));
    await NodeFSP.writeFile(outsideImg, PNG);
    await NodeFSP.symlink(outsideImg, escapeLink);

    expect(
      await resolveClubSendAttachments({
        text: "hi",
        attachments: ["relative.png"],
        allowedRoots: [workspace],
      }),
    ).toMatchObject({ ok: false });
    expect(
      await resolveClubSendAttachments({
        text: "hi",
        attachments: [NodePath.join(workspace, "missing.png")],
        allowedRoots: [workspace],
      }),
    ).toMatchObject({ ok: false });
    expect(
      await resolveClubSendAttachments({
        text: "hi",
        attachments: [emptyPath],
        allowedRoots: [workspace],
      }),
    ).toMatchObject({ ok: false });
    // 非授权目录内的文件即使存在且是图片也拒绝
    expect(
      await resolveClubSendAttachments({
        text: "hi",
        attachments: [outsideImg],
        allowedRoots: [workspace],
      }),
    ).toMatchObject({ ok: false });
    // 工作区内指向授权目录外的符号链接经 realpath 拦截
    expect(
      await resolveClubSendAttachments({
        text: "hi",
        attachments: [escapeLink],
        allowedRoots: [workspace],
      }),
    ).toMatchObject({ ok: false });
    // 正文 Markdown 引用非授权目录或符号链接逃逸图片时绝不自动附带
    const autoOutside = await resolveClubSendAttachments({
      text: `![x](${outsideImg})\n![y](${escapeLink})`,
      allowedRoots: [workspace],
    });
    expect(autoOutside).toMatchObject({ ok: true, attachments: [] });
  });

  it("明确拒绝敏感目录（~/.ssh、~/.aws、~/.gnupg、/etc）、隐藏/凭据文件、非白名单类型与含密钥 Markdown", async () => {
    const fakeHome = await makeTempDir("club-send-home-");
    const workspace = NodePath.join(fakeHome, "repo");
    const sshDir = NodePath.join(fakeHome, ".ssh");
    const awsDir = NodePath.join(fakeHome, ".aws");
    const gnupgDir = NodePath.join(fakeHome, ".gnupg");
    const secretsSubdir = NodePath.join(workspace, "secrets");
    await Promise.all([
      NodeFSP.mkdir(workspace, { recursive: true }),
      NodeFSP.mkdir(sshDir, { recursive: true }),
      NodeFSP.mkdir(awsDir, { recursive: true }),
      NodeFSP.mkdir(gnupgDir, { recursive: true }),
      NodeFSP.mkdir(secretsSubdir, { recursive: true }),
    ]);

    const sshKey = NodePath.join(sshDir, "id_rsa");
    const awsCreds = NodePath.join(awsDir, "credentials");
    const gpgKey = NodePath.join(gnupgDir, "secring.gpg");
    const dotenvFile = NodePath.join(workspace, ".env");
    const secretPdf = NodePath.join(secretsSubdir, "report.pdf");
    const pemFile = NodePath.join(workspace, "server.pem");
    const jsonFile = NodePath.join(workspace, "config.json");
    const svgFile = NodePath.join(workspace, "diagram.svg");
    const leakyMd = NodePath.join(workspace, "notes.md");
    const safeMd = NodePath.join(workspace, "summary.md");
    await Promise.all([
      NodeFSP.writeFile(sshKey, "private-key"),
      NodeFSP.writeFile(awsCreds, "aws_secret_access_key=xxx"),
      NodeFSP.writeFile(gpgKey, "gpg-data"),
      NodeFSP.writeFile(dotenvFile, "TOKEN=secret"),
      NodeFSP.writeFile(secretPdf, "%PDF-1.4\n"),
      NodeFSP.writeFile(pemFile, "-----BEGIN PRIVATE KEY-----"),
      NodeFSP.writeFile(jsonFile, '{"ok":true}'),
      NodeFSP.writeFile(svgFile, "<svg></svg>"),
      NodeFSP.writeFile(leakyMd, "token: ghp_" + "0123456789abcdef".repeat(3)),
      NodeFSP.writeFile(safeMd, "# 发布摘要\n一切正常"),
    ]);

    // 即使调用方错误传入了根目录或 homeDir，也会被过滤，绝不放行敏感目录
    const roots = [workspace, fakeHome, "/"];
    for (const denied of [
      "~/.ssh/id_rsa",
      "~/.aws/credentials",
      "~/.gnupg/secring.gpg",
      "/etc/hosts",
      dotenvFile,
      secretPdf,
      pemFile,
      jsonFile,
      svgFile,
      leakyMd,
    ]) {
      const res = await resolveClubSendAttachments({
        text: "附件",
        attachments: [denied],
        allowedRoots: roots,
        homeDir: fakeHome,
      });
      expect(res.ok, `should reject ${denied}`).toBe(false);
    }

    const okMd = await resolveClubSendAttachments({
      text: "汇报",
      attachments: [safeMd],
      allowedRoots: defaultClubSendAllowedRoots({ projectRoot: workspace, tmpDir: null }),
      homeDir: fakeHome,
    });
    expect(okMd.ok).toBe(true);
    if (okMd.ok) {
      expect(okMd.attachments).toEqual([
        {
          path: await NodeFSP.realpath(safeMd),
          name: "summary.md",
          mimeType: "text/markdown",
        },
      ]);
    }
  });
});
