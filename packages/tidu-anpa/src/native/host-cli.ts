import { realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Scope } from "./network.js";
import { inputRecord, key, scope } from "./plan.js";
import { isTaskCost } from "./task-metrics.js";
import { parseVerifierCommand, runVerifierCommand } from "./verification.js";

export const wrappedHookEnvironment = "TIDU_ANPA_WRAPPED";

export const parseCliHost = (value: unknown) => {
  const { executable, args = [], delivery, verify } = inputRecord(value);
  if (
    typeof executable !== "string" ||
    !isAbsolute(executable) ||
    executable.includes("\0") ||
    !Array.isArray(args) ||
    args.length > 64 ||
    !args.every((arg): arg is string => typeof arg === "string" && !arg.includes("\0")) ||
    (delivery !== "argv" && delivery !== "stdin" && delivery !== "file")
  )
    throw new Error("Invalid ANPA CLI capability.");
  const promptCount = args.filter((arg) => arg === "{prompt}").length;
  const fileCount = args.filter((arg) => arg === "{promptFile}").length;
  if (promptCount !== Number(delivery === "argv") || fileCount !== Number(delivery === "file"))
    throw new Error("Use exactly one placeholder for the selected ANPA CLI delivery mode.");
  if (verify === undefined) return { executable, args, delivery };
  const verifier = inputRecord(verify);
  const report = verifier.report ?? "none";
  if (report !== "none" && report !== "personal" && report !== "shared")
    throw new Error("Invalid ANPA CLI reporting policy.");
  if (verifier.retry !== undefined && (typeof verifier.retry !== "boolean" || report !== "shared"))
    throw new Error("ANPA feedback retry requires shared reporting.");
  if (verifier.learn !== undefined && (typeof verifier.learn !== "boolean" || report !== "shared"))
    throw new Error("ANPA hook learning requires shared reporting.");
  return {
    executable,
    args,
    delivery,
    verifier: {
      ...parseVerifierCommand(verifier),
      scope: scope(verifier),
      report,
      retry: verifier.retry === true,
      ...(report === "shared" && verifier.learn !== false ? { learn: true } : {}),
    },
  };
};

export const cliInvocation = async (
  host: ReturnType<typeof parseCliHost>,
  task: string | Record<string, unknown>,
  directory: string | undefined,
) => {
  const prompt =
    typeof task === "string"
      ? task
      : `Use the goal and pinned ANPA task context below. A reported execution receipt describes completed steps; do not repeat them.\n\n${JSON.stringify(task, null, 2)}\n`;
  if (host.delivery === "stdin") return { args: host.args, input: prompt };
  if (host.delivery === "argv") {
    // A plain prompt beginning with a hyphen must remain a positional argument.
    const argument = typeof task === "string" && prompt.startsWith("-") ? ` ${prompt}` : prompt;
    if (Buffer.byteLength(argument) > 24_576)
      throw new Error("ANPA CLI prompt is too large for argv delivery; use stdin or file.");
    return { args: host.args.map((arg) => (arg === "{prompt}" ? argument : arg)) };
  }
  if (!directory) throw new Error("ANPA CLI file delivery requires a temporary directory.");
  const path = join(directory, "prompt.txt");
  await writeFile(path, prompt, { flag: "wx", mode: 0o600 });
  return { args: host.args.map((arg) => (arg === "{promptFile}" ? path : arg)) };
};

export const verifyCliRun = async (
  host: ReturnType<typeof parseCliHost>,
  verifier: NonNullable<ReturnType<typeof parseCliHost>["verifier"]>,
  invocation: Scope & {
    eventId: string;
    version: string | null;
    revision: string;
    exitCode: number | null;
  },
) => {
  if ((await realpath(host.executable)) === (await realpath(verifier.executable)))
    throw new Error("The ANPA verifier must be independent of the host executable.");
  const result = await runVerifierCommand(verifier, { ...invocation, workspace: process.cwd() });
  if (
    result.eventId !== invocation.eventId ||
    (result.outcome !== "passed" && result.outcome !== "failed")
  )
    throw new Error("Invalid ANPA CLI verification receipt.");
  return {
    eventId: invocation.eventId,
    outcome:
      [0, null].includes(invocation.exitCode) && result.outcome === "passed" ? "passed" : "failed",
    evidenceRef: key(result.evidenceRef),
    consent: result.consent === true,
    ...(isTaskCost(result.costMicrosUsd) ? { costMicrosUsd: result.costMicrosUsd } : {}),
    sourceRef: result.sourceRef,
    evidence: result.evidence,
    observation: result.observation,
    visiblePlan: result.visiblePlan,
  };
};
