import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { installedKitEntry } from "./cli-kit.js";
import { configDir } from "./native/files.js";

export async function renderTokenSources(environment = process.env) {
  const hostProfile = join(resolve(configDir(environment)), "host.json");
  const kitProfile =
    environment.ANPA_KIT_PROFILE_PATH ??
    ((await installedKitEntry())
      ? join(homedir(), ".jf-anpa-kit", "runtime", "profile.json")
      : undefined);
  const identities = environment.ANPA_SERVER_IDENTITIES_PATH ?? environment.ANPA_IDENTITIES_FILE;
  const lines = [
    "ANPA 令牌来源",
    `  ANPA_TOKEN  ${environment.ANPA_TOKEN?.trim() ? "已设置" : "未设置"}`,
    `  原生配置    ${JSON.stringify(hostProfile)}${existsSync(hostProfile) ? "" : "（文件不存在）"}`,
  ];
  if (environment.ANPA_ADMIN_TOKEN_FILE !== undefined)
    lines.push(`  管理员文件  ${JSON.stringify(environment.ANPA_ADMIN_TOKEN_FILE)}`);
  if (kitProfile && isAbsolute(kitProfile))
    lines.push(`  Kit 配置   ${JSON.stringify(kitProfile)}`);
  if (identities && isAbsolute(identities))
    lines.push(`  服务端身份  ${JSON.stringify(identities)}（令牌摘要与角色）`);
  else lines.push("  服务端身份  ANPA_IDENTITIES_FILE（令牌摘要与角色）");
  lines.push("", "管理员令牌由团队管理员发放。授权时可在终端隐藏输入。", "");
  return lines.join("\n");
}
