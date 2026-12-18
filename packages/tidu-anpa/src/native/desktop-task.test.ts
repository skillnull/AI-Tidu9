import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { text } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { createDesktopTasks, type Delegation } from "./desktop/task.js";
import { NativeRequestError } from "./plan.js";

const receipt = { status: "tool_executed", outputs: { actions: 1, controls: [], verified: true } };

async function localTasks(context: TestContext) {
  const tasks = createDesktopTasks();
  const server = createServer(tasks.handle);
  server.listen(0, "127.0.0.1");
  context.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const performed: string[] = [];
  const issue = (
    overrides: Partial<Pick<Delegation, "current" | "expires">> & {
      run?: () => Promise<unknown>;
    } = {},
  ) => {
    const { run, ...validity } = overrides;
    const task: Delegation = {
      goal: 'Pick <one> & "confirm"',
      application: "org.example.sample",
      action: "AXPress",
      expires: Date.now() + 60_000,
      current: () => true,
      choices: ["First", "<Second>"].map((name) => ({
        name,
        async run() {
          performed.push(name);
          return run ? run() : receipt;
        },
      })),
      ...validity,
    };
    const { url, expiresAt } = tasks.issue(task, address.port);
    assert.equal(Date.parse(expiresAt), task.expires);
    return new URL(url);
  };
  return { issue, performed };
}

// Use the HTTP client directly so a rejected Host header cannot be rewritten by fetch.
function submit(url: URL, body: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; html: string }>((resolve, reject) => {
    const message = request(url, {
      method: "POST",
      headers: {
        origin: url.origin,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(Buffer.byteLength(body)),
        ...headers,
      },
    });
    message.on("error", reject);
    message.on("response", (response) => {
      const status = response.statusCode;
      if (status === undefined) return reject(new Error("Missing HTTP status."));
      text(response).then((html) => resolve({ status, html }), reject);
    });
    message.end(body);
  });
}

async function form(url: URL) {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const html = await response.text();
  const csrf = html.match(/name="csrf" value="([^"]+)"/u)?.[1];
  assert.ok(csrf);
  const body = new URLSearchParams({ csrf, choice: "1" }).toString();
  return { html, body, headers: response.headers };
}

test("opening a desktop task never acts and only the selected same-origin choice runs", async (context) => {
  const { issue, performed } = await localTasks(context);
  const url = issue();
  const { html, body, headers } = await form(url);
  assert.equal(headers.get("cache-control"), "no-store");
  assert.equal(headers.get("referrer-policy"), "same-origin");
  assert.match(headers.get("content-security-policy") ?? "", /form-action 'self'/u);
  assert.match(html, /Pick &lt;one&gt; &amp; &quot;confirm&quot;/u);
  assert.match(html, /<form method="post">/u);
  assert.match(html, /name="choice" value="1">&lt;Second&gt;/u);
  assert.deepEqual(performed, []);
  const result = await submit(url, body);
  assert.equal(result.status, 200);
  assert.match(result.html, /已验证/u);
  assert.deepEqual(performed, ["<Second>"]);
  assert.doesNotMatch(result.html, /<Second>|name="csrf"/u);
  assert.equal((await fetch(url)).status, 410);
  assert.equal((await submit(url, body)).status, 410);
  assert.equal(performed.length, 1);
});

test("invalid requests never run a choice or consume a valid task", async (context) => {
  const { issue, performed } = await localTasks(context);
  const url = issue();
  const { body } = await form(url);
  const invalidHeaders: Record<string, string>[] = [
    { host: "example.invalid" },
    { forwarded: "for=localhost" },
    { "x-forwarded-for": "127.0.0.1" },
    { "x-forwarded-host": url.host },
    { origin: "null" },
    { origin: "" },
    { origin: "https://example.invalid" },
    { "content-type": "text/plain" },
  ];
  for (const headers of invalidHeaders) {
    const response = await submit(url, body, headers);
    assert.ok([403, 410].includes(response.status), Object.keys(headers).join());
    assert.match(response.html, /未执行/u);
  }
  for (const invalid of [
    "choice=1",
    "csrf=invalid&choice=1",
    `${body}&choice=0`,
    `${body}&extra=value`,
    body.replace("choice=1", "choice=7"),
    body.replace("choice=1", "choice=-1"),
    body.repeat(4),
  ]) {
    assert.ok([403, 410].includes((await submit(url, invalid)).status));
  }
  assert.deepEqual(performed, []);
  assert.equal((await submit(url, body)).status, 200);
  assert.deepEqual(performed, ["<Second>"]);
});

test("a newer task, a stale snapshot or expiry prevents execution", async (context) => {
  const { issue, performed } = await localTasks(context);
  const old = issue();
  const previous = await form(old);
  let active = true;
  const current = issue({ current: () => active });
  assert.equal((await submit(old, previous.body)).status, 410);
  assert.equal((await submit(current, previous.body)).status, 403);
  const fresh = await form(current);
  active = false;
  assert.equal((await submit(current, fresh.body)).status, 410);
  assert.equal((await fetch(issue({ expires: Date.now() - 1 }))).status, 410);
  assert.deepEqual(performed, []);
});

test("the task is consumed before a concurrent request can trigger a second action", async (context) => {
  const { issue } = await localTasks(context);
  let starts = 0;
  let finish: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const run = async () => {
    starts++;
    if (starts === 1) await pending;
    return receipt;
  };
  const url = issue({ run });
  const { body } = await form(url);
  const requests = [submit(url, body), submit(url, body.replace("choice=1", "choice=0"))];
  const first = await Promise.race(requests).finally(() => finish?.());
  assert.equal(first.status, 410);
  const responses = await Promise.all(requests);
  assert.equal(responses.filter(({ status }) => status === 200).length, 1);
  assert.equal(starts, 1);
});

test("an interrupted action does not report success, leak details or allow replay", async (context) => {
  const { issue } = await localTasks(context);
  for (const failure of [
    new NativeRequestError(422, "private detail"),
    new Error("private detail"),
  ]) {
    const run = async () => {
      throw failure;
    };
    const url = issue({ run });
    const { body } = await form(url);
    const result = await submit(url, body);
    assert.equal(result.status, failure instanceof NativeRequestError ? 422 : 503);
    assert.doesNotMatch(result.html, /private detail|已验证/u);
    assert.equal((await submit(url, body)).status, 410);
  }
});

test("a driver response must confirm one verified action to report success", async (context) => {
  const { issue } = await localTasks(context);
  for (const invalid of [
    undefined,
    { ...receipt, status: "continue_in_host" },
    { ...receipt, outputs: { ...receipt.outputs, actions: 0 } },
    { ...receipt, outputs: { actions: 1 } },
    { ...receipt, outputs: { ...receipt.outputs, verified: false } },
  ]) {
    const url = issue({ run: async () => invalid });
    const { body } = await form(url);
    const result = await submit(url, body);
    assert.equal(result.status, 422);
    assert.match(result.html, /未验证/u);
    assert.equal((await submit(url, body)).status, 410);
  }
});
