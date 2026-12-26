// @effect-diagnostics nodeBuiltinImport:off -- The launcher runs before dependencies are installed.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export function resolveClubHome(home: string | undefined, hub: string): string {
  const root = NodePath.resolve(home || NodePath.join(NodeOS.homedir(), ".club-community"));
  const service = (home && hub ? new URL(hub).href : hub).replace(/\/+$/, "");
  // Preserve the original default directory names, including the JSON array in the digest.
  const scope = service
    ? NodeCrypto.createHash("sha256")
        .update(JSON.stringify([service]))
        .digest("hex")
        .slice(0, 16)
    : "local";
  const scoped = NodePath.join(root, scope);
  const legacy = NodePath.join(root, "userdata");
  if (!home || !NodeFS.existsSync(legacy) || NodeFS.existsSync(scoped)) return scoped;

  // Before workspaces were partitioned a custom root held a single profile. Keep it in place.
  const owner = NodePath.join(legacy, "club-owner.json");
  if (!NodeFS.existsSync(owner)) return service ? scoped : root;
  if (!service) return scoped;
  try {
    const binding = JSON.parse(NodeFS.readFileSync(owner, "utf8"));
    if (typeof binding?.hubUrl === "string" && binding.userId) {
      return new URL(binding.hubUrl).href.replace(/\/+$/, "") === service ? root : scoped;
    }
  } catch {
    // An interrupted first login can leave an incomplete binding. Never reuse that directory.
  }
  // @effect-diagnostics-next-line globalConsole:off -- The launcher has no app window yet.
  console.warn(
    "Club could not confirm the owner of the old workspace. Its files are unchanged. Check " +
      owner,
  );
  return scoped;
}
