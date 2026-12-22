import { endpointUrl, record } from "../client.js";
import { NativeRequestError } from "./plan.js";

export const serviceActions = ["status", "start", "stop", "restart"] as const;
export type ServiceAction = (typeof serviceActions)[number];
export const serviceControlPath = "/v1/anpa/service/";

export const isServiceAction = (value: unknown): value is ServiceAction =>
  serviceActions.some((action) => action === value);

export async function requestServiceControl(origin: string, action: ServiceAction, token: string) {
  const response = await fetch(`${endpointUrl(origin)}${serviceControlPath}${action}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(70_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    const messages: Record<number, string> = {
      401: "管理员令牌无效或已撤销。",
      403: "需要此服务在身份文件中指定的管理员令牌。",
      404: "当前部署尚未接入 ANPA 服务控制。",
      409: "服务正在执行另一项操作。可用 service status 核对状态。",
    };
    throw new NativeRequestError(
      response.status,
      messages[response.status] ?? `服务控制失败（HTTP ${response.status}）。请先查看服务状态。`,
    );
  }
  const { state, health } = record(await response.json());
  if (
    typeof state !== "string" ||
    !/^[a-z]{1,20}$/u.test(state) ||
    (health !== undefined && (typeof health !== "string" || !/^[a-z]{1,20}$/u.test(health)))
  ) {
    throw new Error("ANPA 服务控制返回无效状态。");
  }
  // State and health are independently reported by Docker.
  return { state, ...(health === undefined ? {} : { health }) };
}
