import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { accountRoles } from "./accounts.js";
import { key } from "./plan.js";
import { callNative, nativeOrigin } from "./service.js";

export async function grantInteractivePermission(endpoint: string | undefined) {
  const origin = nativeOrigin(endpoint);
  const { stdin, stderr } = process;
  if (!stdin.isTTY || !stderr.isTTY) throw new Error("请在交互式终端运行 permission。");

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

  let token: string;
  let username: string;
  let role: string;
  try {
    stderr.write(`ANPA 授权 · ${origin}\n管理员令牌（隐藏输入）：`);
    token = await terminal.question("", prompt);
    hideInput = false;
    stderr.write("\n");
    if (!token || token.length > 512 || /\s/u.test(token)) throw new Error("管理员令牌格式无效。");
    username = key((await terminal.question("用户名：", prompt)).trim());
    const choice = (
      await terminal.question("目标角色（1 普通成员，2 统计汇总，3 管理员）：", prompt)
    ).trim();
    const selected = accountRoles.find(
      (value, index) => choice === value || choice === String(index + 1),
    );
    if (!selected) throw new Error("请选择 1、2 或 3。");
    role = selected;
  } catch (error) {
    if (hideInput) stderr.write("\n");
    if (cancellation.signal.aborted) throw new Error("授权已取消。");
    throw error;
  } finally {
    terminal.close();
  }
  return callNative(origin, "permissions", { username, role }, token);
}
