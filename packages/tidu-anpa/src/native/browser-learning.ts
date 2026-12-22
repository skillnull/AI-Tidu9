import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteObject, readObject, withFileLock } from "./files.js";
import { checksum, digest, inputRecord, key, normalizePlan, scope } from "./plan.js";
import { toolIdentity } from "./tool-reference.js";

export const browserCheck = "browser-recovered";
const roles = ["button", "combobox", "status", "log", "alert", "textbox"] as const;
const operations = ["read", "click", "select"] as const;
const loopback = ["localhost", "127.0.0.1", "[::1]"];
const patternLimit = 4096;
const traceLifetime = 20 * 60_000;

type BrowserRole = (typeof roles)[number];
type BrowserOperation = (typeof operations)[number];
export type BrowserStep = {
  operation: BrowserOperation;
  role: BrowserRole;
  name?: string;
  value?: string;
};

const shortText = (value: unknown) => {
  if (typeof value !== "string" || !value || value.length > 250 || /[\p{Cc}]/u.test(value))
    throw new Error("Use a short, single-line browser action value.");
  return value;
};

const browserAddress = (value: unknown) => {
  const url = new URL(shortText(value));
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Use an approved HTTPS or loopback browser URL without credentials.");
  return url;
};

const browserStep = (value: unknown): BrowserStep => {
  const step = inputRecord(value);
  const operation = operations.find((item) => item === step.operation);
  const role = roles.find((item) => item === step.role);
  if (
    operation === undefined ||
    role === undefined ||
    Object.keys(step).some((field) => !["operation", "role", "name", "value"].includes(field)) ||
    (operation === "click" && (role !== "button" || step.value !== undefined)) ||
    (operation === "select" && role !== "combobox")
  )
    throw new Error("Invalid browser learning step.");
  const name = step.name === undefined ? undefined : shortText(step.name);
  if (operation !== "read" && name === undefined)
    throw new Error("Browser changes require an exact accessible name.");
  return {
    operation,
    role,
    ...(name === undefined ? {} : { name }),
    ...(operation === "click" ? {} : { value: shortText(step.value) }),
  };
};

export async function readBrowserLearning(path: string) {
  if (!isAbsolute(path)) throw new Error("Use an absolute ANPA browser policy path.");
  const config = await readObject(path);
  const target = scope(config);
  const captureUrl = browserAddress(config.url);
  const replayUrl = config.replayUrl === undefined ? captureUrl : browserAddress(config.replayUrl);
  if (!loopback.includes(replayUrl.hostname) && replayUrl.origin === captureUrl.origin)
    throw new Error("Browser recovery must replay on an independent test origin.");
  if (!Array.isArray(config.steps) || config.steps.length < 3 || config.steps.length > 12)
    throw new Error("Provide 3 to 12 browser recovery steps.");
  const steps = config.steps.map(browserStep);
  const first = steps[0];
  const last = steps.at(-1);
  if (
    first?.operation !== "read" ||
    last?.operation !== "read" ||
    first.value === last.value ||
    !steps.some(({ operation }) => operation !== "read")
  )
    throw new Error("Browser recovery requires distinct before and after checks and a repair.");
  return { target, captureUrl, replayUrl, steps };
}

type BrowserLearning = Awaited<ReturnType<typeof readBrowserLearning>>;

export const browserPolicyId = ({ target, steps }: BrowserLearning) =>
  digest(JSON.stringify([target, steps]));

export async function readBrowserPublication(path: string) {
  const policy = await readBrowserLearning(path);
  const config = await readObject(path);
  const publication = inputRecord(config.publication);
  return {
    policy,
    id: browserPolicyId(policy),
    tenant: key(publication.tenant),
    publisher: key(publication.publisher),
    tool: toolIdentity(inputRecord(publication.tool)),
  };
}

const planSteps = {
  read: "Read and match the approved browser checkpoint.",
  click: "Activate the approved browser control.",
  select: "Select the approved setting value.",
};

export const browserPlan = ({ target, steps }: BrowserLearning) => ({
  operation: "browser.recovery",
  scenario: target.task,
  targetInput: null,
  appliesWhen: "The authorized application shows the browser recovery profile's initial failure.",
  excludesWhen: "The current application or environment differs from the verified profile.",
  checkpoints: ["The UI shows the initial fault and confirms the corrected state after retry."],
  stopWhen: "The approved target, action or expected result is unavailable.",
  acceptance: [browserCheck],
  steps: steps.map(({ operation }) => planSteps[operation]),
});

export const matchesBrowserPlan = (policy: BrowserLearning, candidate: unknown) =>
  isDeepStrictEqual(normalizePlan(candidate), normalizePlan(browserPlan(policy)));

export const describeBrowserSteps = ({ steps }: BrowserLearning) =>
  steps.map(({ operation, role, name, value }) => ({
    operation,
    role,
    name,
    /** Approved UI expectation. Text field values are private. */
    expected: operation === "read" && role !== "textbox" ? value : undefined,
    /** Approved option for a selection action. */
    value: operation === "select" && role === "combobox" ? value : undefined,
  }));

const literal = String.raw`(?:"[^"\\\r\n]{1,250}"|'[^'\\\r\n]{1,250}')`;
const identifier = String.raw`[A-Za-z_$][\w$]*`;
const openCall = new RegExp(
  String.raw`^(?:let|const|var)\s+(?<tab>${identifier})\s*=\s*await cua\.createBrowserTab\(\s*['"]iab['"]\s*,\s*(?<url>${literal})\s*,\s*\{\s*visible:\s*false\s*\}\s*\)$`,
  "u",
);
const navigateCall = new RegExp(
  String.raw`^await (?<tab>${identifier})\.goto\(\s*(?<url>${literal})\s*\)$`,
  "u",
);
const inspectCall = new RegExp(
  String.raw`^(?:nodeRepl\.write\(\s*)?await ${identifier}\.(?:playwright\.domSnapshot|ax\.(?:get|write))\(\)\s*\)?$`,
  "u",
);
const stepCall = new RegExp(
  String.raw`^await (?<tab>${identifier})\.playwright\.getByRole\(\s*(?<role>${literal})(?:\s*,\s*\{\s*name:\s*(?<name>${literal})\s*,\s*exact:\s*true\s*\})?\s*\)\.(?<method>innerText|click|selectOption)\(\s*(?<value>${literal})?\s*\)$`,
  "u",
);
const unquote = (source: string | undefined) => source?.slice(1, -1);

const browserScript = (code: unknown) =>
  typeof code === "string" && code.length <= patternLimit ? code.trim().replace(/;$/u, "") : "";

const navigation = (script: string) => (openCall.exec(script) ?? navigateCall.exec(script))?.groups;

function roleAction(script: string) {
  const prints = script.startsWith("nodeRepl.write(") && script.endsWith(")");
  const method = stepCall.exec(prints ? script.slice(15, -1) : script)?.groups;
  if (method?.tab && (method.method === "innerText") === prints) return method;
}

export function browserOperation(code: unknown) {
  const script = browserScript(code);
  if (inspectCall.test(script)) return "host-browser-inspect";
  if (navigation(script) || roleAction(script)) return "host-browser-operation";
}

function observedStep(script: string, response: unknown) {
  const method = roleAction(script);
  if (!method?.tab) return;
  const role = roles.find((option) => option === unquote(method.role));
  if (role === undefined) return;
  const name = unquote(method.name);
  const locator = { role, ...(name === undefined ? {} : { name }) };
  if (method.method === "click" && method.value === undefined)
    return { tab: method.tab, locator, operation: "click" };
  if (method.method === "selectOption" && method.value !== undefined)
    return { tab: method.tab, locator, operation: "select", value: unquote(method.value) };
  if (method.method === "innerText" && method.value === undefined) {
    const content =
      response && typeof response === "object" && "content" in response
        ? response.content
        : undefined;
    const texts = Array.isArray(content)
      ? content.flatMap((item: unknown) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return [];
          const part = inputRecord(item);
          return part.type === "text" && typeof part.text === "string" ? [part.text.trim()] : [];
        })
      : typeof response === "string"
        ? [response.trim()]
        : [];
    if (texts.length && texts.every((text) => text.length <= patternLimit))
      return { tab: method.tab, locator, operation: "read", texts };
  }
}

const readTrace = (path: string) =>
  readObject(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

export async function observeBrowser(
  path: string,
  directory: string,
  event: { session: string; turn: string; call: string; script: string; response: unknown },
) {
  const script = browserScript(event.script);
  if (!script) return;
  const policy = await readBrowserLearning(path);
  const signature = browserPolicyId(policy);
  const receipt = digest(event.call);
  const trace = join(
    directory,
    `${digest(JSON.stringify([event.session, event.turn, signature]))}.json`,
  );
  const opening = navigation(script);
  if (opening?.tab) {
    const approved = unquote(opening.url) === policy.captureUrl.href;
    if (approved) await mkdir(directory, { recursive: true, mode: 0o700 });
    else if ((await readTrace(trace))?.tab !== opening.tab) return;
    await withFileLock(`${trace}.lock`, async () => {
      const current = await readTrace(trace);
      if (Array.isArray(current?.receipts) && current.receipts.includes(receipt)) return;
      if (approved)
        await atomicWriteObject(trace, {
          tab: opening.tab,
          receipts: [receipt],
          updatedAt: Date.now(),
        });
      else if (current?.tab === opening.tab) await rm(trace, { force: true });
    });
    return;
  }
  const seen = observedStep(script, event.response);
  if (!seen) return;
  const previous = await readTrace(trace);
  if (!previous || previous.tab !== seen.tab) return;
  return withFileLock(`${trace}.lock`, async () => {
    const current = await readTrace(trace);
    if (
      current?.tab !== seen.tab ||
      !Array.isArray(current.receipts) ||
      typeof current.updatedAt !== "number" ||
      Date.now() - current.updatedAt > traceLifetime ||
      current.receipts.includes(receipt)
    )
      return;
    const step = policy.steps[current.receipts.length - 1];
    if (!step) return;
    const { operation, value, ...locator } = step;
    if (
      operation !== seen.operation ||
      !isDeepStrictEqual(locator, seen.locator) ||
      (operation === "select" && value !== seen.value) ||
      (operation === "read" && !seen.texts?.includes(value ?? ""))
    )
      return;
    const receipts = [...current.receipts.map(checksum), receipt];
    const updated = { ...current, receipts, updatedAt: Date.now() };
    if (receipts.length !== policy.steps.length + 1) {
      await atomicWriteObject(trace, updated);
      return;
    }
    const evidenceRef = digest(JSON.stringify([signature, receipts]));
    return {
      consent: true,
      outcome: "observed",
      eventId: digest(JSON.stringify([event.session, event.turn, signature])),
      evidenceRef,
      browser: signature,
      complete: () => rm(trace, { force: true }),
    };
  });
}
