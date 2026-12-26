import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

export const mobileGeneratedModules = [
  "device-stream",
  "preview-stream",
  "third-party-licenses",
] as const;

// Bind the module name and exact script bytes. Cleanup compares the whole package
// file, so extra metadata and edits to either file keep the checkout.
export function mobileModulePackage(name: string, contents: Uint8Array) {
  const digest = sha256
    .create()
    .update(new TextEncoder().encode(name + "\0"))
    .update(contents)
    .digest();
  return JSON.stringify({ main: "index.js", sha256: bytesToHex(digest) }) + "\n";
}
