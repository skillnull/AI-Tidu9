import { createHmac, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteObject, configDir, readObject, withFileLock } from "./files.js";
import type { parseCliHost } from "./host-cli.js";
import { checksum, digest, feedbackSignal, inputRecord, NativeRequestError } from "./plan.js";
import { callNative, nativeOrigin } from "./service.js";

type Feedback = NonNullable<ReturnType<typeof feedbackSignal>>;
type Verifier = NonNullable<ReturnType<typeof parseCliHost>["verifier"]>;
const retention = 7 * 24 * 60 * 60 * 1000;
const outbox = () => join(configDir(), "feedback-outbox");
const queueDir = (endpoint: string | undefined, verifier: Verifier, account?: string) =>
  account === undefined
    ? outbox()
    : join(outbox(), digest(JSON.stringify([nativeOrigin(endpoint), verifier, account])));
const queueFiles = async (path: string) =>
  (
    await readdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })
  ).filter((entry) => /^[a-z0-9-]{1,80}\.json$/u.test(entry));

const expireQueue = async (path: string) => {
  const remaining = [];
  let expired = 0;
  for (const name of await queueFiles(path)) {
    const item = await readObject(join(path, name)).catch(() => undefined);
    if (typeof item?.created === "number" && Date.now() - item.created >= retention) {
      await rm(join(path, name), { force: true });
      expired++;
    } else remaining.push({ name, item });
  }
  return { remaining, expired };
};

const feedbackKey = async (create: boolean) => {
  const path = join(configDir(), "feedback-outbox-key.json");
  if (create)
    await atomicWriteObject(
      path,
      { secret: randomBytes(32).toString("hex") },
      { createOnly: true },
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && !create) return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (
    !info.isFile() ||
    (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
  )
    throw new Error("Invalid permissions for the ANPA feedback queue key.");
  return checksum((await readObject(path)).secret);
};

const accountBinding = (secret: string, directory: string, item: unknown) =>
  createHmac("sha256", Buffer.from(secret, "hex"))
    .update(JSON.stringify([directory, item]))
    .digest("hex");

export const hostBinding = (
  endpoint: string | undefined,
  details: unknown,
  token = process.env.ANPA_TOKEN,
) => {
  if (!token) throw new Error("ANPA_TOKEN is required for scoped feedback.");
  return createHmac("sha256", token)
    .update(JSON.stringify([nativeOrigin(endpoint), details]))
    .digest("hex");
};

const sendFeedback = async (
  endpoint: string | undefined,
  event: Feedback,
  account?: string,
  token?: string,
) => {
  const receipt = await callNative(endpoint, "feedback", { ...event, account }, token);
  if (receipt.status !== "recorded") throw new Error("ANPA feedback is unconfirmed.");
  return { status: "recorded" } as const;
};

const authenticationBlocked = (error: unknown) =>
  error instanceof NativeRequestError && [401, 403].includes(error.status);

const retryable = (error: unknown) =>
  !(error instanceof NativeRequestError) ||
  [408, 429].includes(error.status) ||
  error.status >= 500;

export const deliverHostFeedback = async (
  endpoint: string | undefined,
  event: Feedback,
  verifier?: Verifier,
  account?: string,
) => {
  if (!verifier?.retry) return sendFeedback(endpoint, event, account);
  const directory = queueDir(endpoint, verifier, account);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const path = join(directory, `${event.eventId}.json`);
  const created = Date.now();
  const secret = account === undefined ? undefined : await feedbackKey(true);
  await withFileLock(join(directory, ".write-lock"), async () => {
    const { remaining } = await expireQueue(directory);
    const existing = remaining.find(({ name }) => name === `${event.eventId}.json`);
    if (existing) {
      if (JSON.stringify(existing.item?.event) !== JSON.stringify(event))
        throw new Error("ANPA feedback does not match the queued event.");
      return;
    }
    if (remaining.length >= 128) throw new Error("ANPA feedback outbox is full.");
    const item = { event, created, account };
    const binding =
      secret === undefined
        ? hostBinding(endpoint, [verifier, event, created])
        : accountBinding(secret, directory, item);
    await atomicWriteObject(path, { ...item, binding }, { createOnly: true });
  });
  try {
    const receipt = await sendFeedback(endpoint, event, account);
    await rm(path, { force: true });
    return receipt;
  } catch (error) {
    if (retryable(error) || (account !== undefined && authenticationBlocked(error)))
      return { status: "queued" } as const;
    await rm(path, { force: true });
    throw error;
  }
};

export const retryHostFeedback = async (
  endpoint: string | undefined,
  verifier: Verifier,
  token = process.env.ANPA_TOKEN,
) => {
  if (!verifier.retry) throw new Error("ANPA feedback retry is not enabled for this host.");
  const result = {
    recorded: 0,
    pending: 0,
    skipped: 0,
    expired: 0,
    rejected: 0,
    legacyUnmatched: 0,
  };
  let account: string | undefined;
  if (!token) return { ...result, status: "authentication_required" };
  try {
    account = checksum((await callNative(endpoint, "feedback-account", {}, token)).account);
  } catch (error) {
    if (authenticationBlocked(error)) return { ...result, status: "authentication_required" };
    if (retryable(error)) return { ...result, status: "service_unavailable" };
    if (!(error instanceof NativeRequestError && error.status === 404)) throw error;
  }
  const secret = account === undefined ? undefined : await feedbackKey(false);
  const queues = account === undefined ? [undefined] : [account, undefined];
  const deliverable: { path: string; event: Feedback; account?: string }[] = [];
  for (const owner of queues) {
    const directory = queueDir(endpoint, verifier, owner);
    const { remaining, expired } = await expireQueue(directory);
    result.expired += expired;
    for (const { name, item } of remaining) {
      const path = join(directory, name);
      if (typeof item?.created !== "number" || item.created > Date.now()) {
        result.skipped++;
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
        (owner !== undefined &&
          (item.account !== owner ||
            !secret ||
            item.binding !==
              accountBinding(secret, directory, { event, created: item.created, account: owner })))
      ) {
        result.skipped++;
        continue;
      }
      if (
        owner === undefined &&
        item.binding !== hostBinding(endpoint, [verifier, event, item.created], token)
      ) {
        result.legacyUnmatched++;
        continue;
      }
      deliverable.push({ path, event, account: owner });
    }
  }
  result.pending = deliverable.length;
  for (const { path, event, account: owner } of deliverable) {
    try {
      await sendFeedback(endpoint, event, owner, token);
      await rm(path, { force: true });
      result.recorded++;
    } catch (error) {
      if (authenticationBlocked(error)) return { ...result, status: "authentication_required" };
      if (retryable(error)) return { ...result, status: "service_unavailable" };
      await rm(path, { force: true });
      result.rejected++;
    }
    result.pending--;
  }
  return result;
};
