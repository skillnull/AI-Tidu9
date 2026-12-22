import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { accountRoles } from "./accounts.js";
import { readHostProfileSettings } from "./host.js";
import { key, NativeRequestError } from "./plan.js";
import { callNative, nativeOrigin } from "./service.js";

const validAdminToken = (token: string) => /^\S{1,512}$/u.test(token);

export async function readAdminCredential(origin: string, title: string) {
  const path = process.env.ANPA_ADMIN_TOKEN_FILE;
  if (path !== undefined) {
    if (!isAbsolute(path)) throw new Error("ANPA_ADMIN_TOKEN_FILE 必须为绝对路径。");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
        throw new Error("管理员令牌文件必须由当前账号持有且仅该账号可访问。");
      const buffer = Buffer.alloc(515);
      const { bytesRead } = await file.read(buffer);
      const token = buffer
        .subarray(0, bytesRead)
        .toString("utf8")
        .replace(/\r?\n$/u, "");
      if (bytesRead === buffer.length || bytesRead !== stat.size || !validAdminToken(token))
        throw new Error("管理员令牌文件格式无效。");
      return token;
    } finally {
      await file.close();
    }
  }
  if (process.env.ANPA_TOKEN) return process.env.ANPA_TOKEN;
  try {
    const { token } = await readHostProfileSettings(origin);
    if (token) return token;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new Error("请在终端输入管理员令牌，或设置 ANPA_ADMIN_TOKEN_FILE / ANPA_TOKEN。");
  return (await readAdminInput(origin, title, async () => undefined)).token;
}

export async function readAdminInput<Details>(
  origin: string,
  title: string,
  collect: (ask: (question: string) => Promise<string>) => Promise<Details>,
) {
  const { stdin, stderr } = process;
  if (!stdin.isTTY || !stderr.isTTY) throw new Error(`${title}需要交互式终端才能输入令牌。`);

  let hideInput = true;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (hideInput) done();
      else stderr.write(chunk, done);
    },
  });
  const terminal = createInterface({ input: stdin, output, terminal: true, historySize: 0 });
  const cancellation = new AbortController();
  terminal.once("close", () => cancellation.abort());
  terminal.on("SIGINT", () => terminal.close());
  const prompt = { signal: cancellation.signal };

  try {
    stderr.write(`${title} · ${origin}\n管理员令牌（隐藏输入）：`);
    const token = await terminal.question("", prompt);
    hideInput = false;
    stderr.write("\n");
    if (!validAdminToken(token)) throw new Error("管理员令牌格式无效。");
    return { token, details: await collect((question) => terminal.question(question, prompt)) };
  } catch (error) {
    if (hideInput) stderr.write("\n");
    if (cancellation.signal.aborted) throw new Error(`${title}已取消。`);
    throw error;
  } finally {
    terminal.close();
  }
}

export async function grantInteractivePermission(endpoint: string | undefined) {
  const origin = nativeOrigin(endpoint);
  const { token, details } = await readAdminInput(origin, "ANPA 授权", async (ask) => {
    const username = key((await ask("用户名：")).trim());
    const choice = (await ask("目标角色（1 普通成员，2 统计汇总，3 管理员）：")).trim();
    const role = accountRoles.find(
      (value, index) => choice === value || choice === String(index + 1),
    );
    if (!role) throw new Error("请选择 1、2 或 3。");
    return { username, role };
  });
  return callAdmin(origin, "permissions", details, token);
}

export async function callAdmin(
  origin: string | undefined,
  action: "dashboard" | "permissions" | "users",
  payload: Record<string, unknown>,
  token?: string,
) {
  try {
    return await callNative(origin, action, payload, token);
  } catch (error) {
    if (!(error instanceof NativeRequestError)) throw error;
    if (error.status === 401) throw new Error("令牌无效或已撤销。请核对令牌及其所属的 ANPA 服务。");
    if (error.status === 403)
      throw new Error(
        action === "dashboard"
          ? "仅 ANPA 管理员可查看团队看板。"
          : action === "users"
            ? "仅 ANPA 管理员可查看用户。"
            : "当前账号无权修改该成员的角色。",
      );
    if (action === "dashboard" && error.status === 404)
      throw new Error("当前 ANPA 服务器尚未提供管理员看板。");
    throw error;
  }
}
