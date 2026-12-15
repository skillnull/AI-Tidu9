import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { checksum, digest, inputRecord, key, NativeRequestError, scope } from "./plan.js";

const execute = promisify(execFile);
export const taskDayMs = 86_400_000;
export const statisticsRetentionDays = 90;
export const startOfRetainedDays = (now: number, days = statisticsRetentionDays) =>
  Math.floor(now / taskDayMs) * taskDayMs - (days - 1) * taskDayMs;
export const isTaskCost = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 1_000_000_000_000;
const duration = (value: unknown, max: number) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max)
    throw new NativeRequestError(400, "Invalid ANPA task measurement.");
  return value;
};

export const taskMeasurement = (input: Record<string, unknown>, now: number) => {
  const started = duration(input.started, now);
  const finished = duration(input.finished, now + 60_000);
  if (finished < started || now - started > taskDayMs || finished - started > taskDayMs)
    throw new NativeRequestError(400, "ANPA task measurement is outside its reporting window.");
  const identity = inputRecord(input.identity ?? {});
  const gitUser = identity.gitUser;
  if (
    gitUser !== undefined &&
    (typeof gitUser !== "string" ||
      !gitUser.trim() ||
      gitUser.length > 80 ||
      /[\p{Cc}]/u.test(gitUser))
  )
    throw new NativeRequestError(400, "Invalid ANPA Git identity.");
  if (input.outcome !== "completed" && input.outcome !== "failed" && input.outcome !== "passed")
    throw new NativeRequestError(400, "Invalid ANPA task outcome.");
  if (input.costMicrosUsd !== undefined && !isTaskCost(input.costMicrosUsd))
    throw new NativeRequestError(400, "Invalid ANPA task cost.");
  return {
    ...scope(input),
    traceId: key(input.traceId),
    host: key(input.host),
    started,
    finished,
    elapsedMs: finished - started,
    day: new Date(finished).toISOString().slice(0, 10),
    outcome: input.outcome,
    costMicrosUsd: input.costMicrosUsd ?? null,
    gitUser: gitUser ?? null,
    device: identity.device === undefined ? null : checksum(identity.device),
  };
};

export const taskIdentity = async (workspace: string, origin: string) => {
  const readGit = async (level: "--global" | "--local") => {
    const result = await execute("git", ["config", level, "user.name"], {
      cwd: workspace,
      timeout: 750,
      maxBuffer: 1024,
    }).catch(() => undefined);
    const gitUser = result?.stdout.trim();
    return gitUser && gitUser.length <= 80 && !/[\p{Cc}]/u.test(gitUser) ? gitUser : undefined;
  };
  const macs = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter(
      (entry) =>
        !entry.internal &&
        /^[a-f\d]{2}(?::[a-f\d]{2}){5}$/iu.test(entry.mac) &&
        entry.mac !== "00:00:00:00:00:00",
    )
    .map((entry) => entry.mac.toLowerCase());
  const selected = [...new Set(macs)].sort()[0];
  return {
    gitUser: (await readGit("--global")) ?? (await readGit("--local")),
    device: selected ? digest(JSON.stringify([origin, selected])) : undefined,
  };
};
