// @effect-diagnostics nodeBuiltinImport:off -- Passwords are derived with Node's asynchronous scrypt.
import * as NodeCrypto from "node:crypto";
import type { ClubLoginInput } from "@t3tools/contracts";
import type { HubTransport } from "./http.ts";
import { HubError, type HubStore } from "./store.ts";

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    NodeCrypto.scrypt(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, hash) => (error ? reject(error) : resolve(hash)),
    );
  });
}

export async function signIn(
  input: ClubLoginInput,
  invite: string | undefined,
  store: HubStore,
  run: HubTransport["run"],
) {
  const username = input.username.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,47}$/.test(username)) {
    throw new HubError({
      code: "invalid_request",
      message: "账号用 2 至 48 位英文字母、数字、点、短横线或下划线",
    });
  }
  if (input.inviteCode !== undefined) {
    if (!invite || invite !== input.inviteCode)
      throw new HubError({ code: "forbidden", message: "邀请码无效或注册已关闭" });
    const salt = NodeCrypto.randomBytes(24).toString("hex");
    const passwordHash = (await derive(input.password, salt)).toString("hex");
    return run(store.passwordSession(username, { salt, passwordHash }));
  }
  const account = await run(store.passwordAccount(username));
  const hash = await derive(
    input.password,
    account?.salt ?? NodeCrypto.randomBytes(24).toString("hex"),
  );
  if (!account || !NodeCrypto.timingSafeEqual(hash, Buffer.from(account.passwordHash, "hex")))
    throw new HubError({ code: "unauthorized", message: "账号或密码有误" });
  return run(store.passwordSession(username));
}
