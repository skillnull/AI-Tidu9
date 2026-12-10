import { createHmac } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteObject, configDir, readObject } from "./files.js";
import type { parseCliHost } from "./host-cli.js";
import { feedbackSignal, inputRecord, NativeRequestError } from "./plan.js";
import { callNative, nativeOrigin } from "./service.js";

type Feedback = NonNullable<ReturnType<typeof feedbackSignal>>;
type Verifier = NonNullable<ReturnType<typeof parseCliHost>["verifier"]>;
const retention = 7 * 24 * 60 * 60 * 1000;
const queueDir = () => join(configDir(), "feedback-outbox");

export const hostBinding = (endpoint: string | undefined, details: unknown) => {
  const token = process.env.ANPA_TOKEN;
  if (!token) throw new Error("ANPA_TOKEN is required for scoped feedback.");
  return createHmac("sha256", token)
    .update(JSON.stringify([nativeOrigin(endpoint), details]))
    .digest("hex");
};

const sendFeedback = async (endpoint: string | undefined, event: Feedback) => {
  const receipt = await callNative(endpoint, "feedback", event);
  if (receipt.status !== "recorded") throw new Error("ANPA feedback is unconfirmed.");
  return { status: "recorded" } as const;
};

const retryable = (error: unknown) =>
  !(error instanceof NativeRequestError) || error.status === 429 || error.status >= 500;

export const deliverHostFeedback = async (
  endpoint: string | undefined,
  event: Feedback,
  verifier?: Verifier,
) => {
  if (!verifier?.retry) return sendFeedback(endpoint, event);
  const directory = queueDir();
  await mkdir(directory, { mode: 0o700, recursive: true });
  if ((await readdir(directory)).length >= 128) throw new Error("ANPA feedback outbox is full.");
  const path = join(directory, `${event.eventId}.json`);
  const created = Date.now();
  await atomicWriteObject(
    path,
    { event, created, binding: hostBinding(endpoint, [verifier, event, created]) },
    { createOnly: true },
  );
  try {
    const receipt = await sendFeedback(endpoint, event);
    await rm(path, { force: true });
    return receipt;
  } catch (error) {
    if (retryable(error)) return { status: "queued" } as const;
    await rm(path, { force: true });
    throw error;
  }
};

export const retryHostFeedback = async (endpoint: string | undefined, verifier: Verifier) => {
  if (!verifier.retry) throw new Error("ANPA feedback retry is not enabled for this host.");
  const directory = queueDir();
  const names = await readdir(directory).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const result = { recorded: 0, pending: 0, skipped: 0, expired: 0, rejected: 0 };
  for (const name of names
    .filter((entry) => /^[a-z0-9-]{1,80}\.json$/u.test(entry))
    .sort()
    .slice(0, 128)) {
    const path = join(directory, name);
    const item = await readObject(path).catch(() => undefined);
    if (typeof item?.created !== "number" || item.created > Date.now()) {
      result.skipped++;
      continue;
    }
    if (Date.now() - item.created >= retention) {
      await rm(path, { force: true });
      result.expired++;
      continue;
    }
    const event = (() => {
      try {
        return feedbackSignal(inputRecord(item.event));
      } catch {
        return null;
      }
    })();
    if (
      !event ||
      `${event.eventId}.json` !== name ||
      event.project !== verifier.scope.project ||
      event.task !== verifier.scope.task ||
      item.binding !== hostBinding(endpoint, [verifier, event, item.created])
    ) {
      result.skipped++;
      continue;
    }
    try {
      await sendFeedback(endpoint, event);
    } catch (error) {
      if (retryable(error)) {
        result.pending++;
        break;
      }
      await rm(path, { force: true });
      result.rejected++;
      continue;
    }
    await rm(path, { force: true });
    result.recorded++;
  }
  return result;
};
