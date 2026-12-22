import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserPolicyId, observeBrowser, readBrowserLearning } from "./browser-learning.js";

test("browser observation requires the configured target, actual checks and ordered actions", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "anpa-browser-observation-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "policy.json");
  const url = "http://127.0.0.1:9715/";
  await writeFile(
    path,
    JSON.stringify({
      project: "workflow-fixture",
      task: "browser-fixture",
      url,
      steps: [
        { operation: "read", role: "status", value: "Service unavailable" },
        { operation: "select", role: "combobox", name: "Destination", value: "active" },
        { operation: "read", role: "status", value: "Service restored" },
      ],
    }),
    { mode: 0o600 },
  );
  const directory = join(root, "traces");
  let invocation = 0;
  const observe = (script: string, text = "", turn = "turn-one") =>
    observeBrowser(path, directory, {
      script,
      session: "test-session",
      turn,
      call: `call-${++invocation}`,
      response: { content: [{ type: "text", text }] },
    });
  const open = `let tab = await cua.createBrowserTab('iab', '${url}', { visible: false });`;
  const read = "nodeRepl.write(await tab.playwright.getByRole('status').innerText());";
  const repair =
    "await tab.playwright.getByRole('combobox', { name: 'Destination', exact: true }).selectOption('active');";
  assert.equal(await observe(read, "Service restored"), undefined);
  assert.equal(await observe(open), undefined);
  assert.equal(await observe(read, "Wrong value"), undefined);
  assert.equal(await observe(repair), undefined);
  assert.equal(await observe(read, "Service unavailable"), undefined);
  assert.equal(await observe(repair, "", "turn-two"), undefined);
  assert.equal(await observe(repair), undefined);
  const completed = await observe(read, "Service restored");
  assert.equal(completed?.browser, browserPolicyId(await readBrowserLearning(path)));
  assert.match(completed?.evidenceRef ?? "", /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(completed), /Service restored|Destination|127\.0\.0\.1/u);
  await completed?.complete();
  const navigate = `await tab.goto('${url}');`;
  assert.equal(await observe(navigate), undefined);
  assert.equal(await observe(read, "Service unavailable"), undefined);
  assert.equal(await observe("await tab.goto('http://127.0.0.1:9715/other');"), undefined);
  assert.equal(await observe(repair), undefined);
  assert.equal(await observe(read, "Service restored"), undefined);
  assert.equal(await observe(navigate), undefined);
  assert.equal(await observe(read, "Service unavailable"), undefined);
  assert.equal(await observe(repair), undefined);
  const desktop = await observe(read, "Service restored");
  assert.equal(desktop?.browser, browserPolicyId(await readBrowserLearning(path)));
  await desktop?.complete();
});
