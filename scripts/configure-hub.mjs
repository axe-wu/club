import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";

const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const file = "apps/hub/.env";
if (!NodeFS.existsSync(file)) {
  const secret = () => NodeCrypto.randomBytes(24).toString("base64url");
  NodeFS.writeFileSync(
    file,
    "POSTGRES_PASSWORD=" + secret() + "\nHUB_INVITE_CODE=" + secret() + "\n",
    {
      mode: 0o600,
      flag: "wx",
    },
  );
  console.log("Created apps/hub/.env. Share only HUB_INVITE_CODE with the people you invite.");
}
const result = NodeChildProcess.spawnSync(
  "docker",
  ["compose", "--env-file", file, "up", "-d", "--build"],
  {
    stdio: "inherit",
  },
);
if (result.error)
  console.error("Docker Compose is required. See docs/self-hosting.md for the PostgreSQL option.");
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(
  "Club is listening on http://127.0.0.1:4300. See docs/self-hosting.md for remote access.",
);
