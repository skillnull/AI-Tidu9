import { randomUUID } from "node:crypto";
import {
  browserCheck,
  browserPolicyId,
  matchesBrowserPlan,
  readBrowserLearning,
} from "./browser-learning.js";
import { checksum, inputRecord } from "./plan.js";

export async function runBrowserReplay(path: string, accept: boolean) {
  const policy = await readBrowserLearning(path);
  const profile = browserPolicyId(policy);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 32_768) throw new Error("Browser verification input is too large.");
    chunks.push(bytes);
  }
  const input = inputRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (accept) {
    const result = inputRecord(input.result);
    return {
      checks: {
        [browserCheck]:
          result.profile === profile &&
          typeof result.replay === "string" &&
          Array.isArray(result.steps) &&
          result.steps.length === policy.steps.length &&
          result.steps.every((passed: unknown) => passed === true),
      },
    };
  }
  checksum(input.id);
  if (input.browser !== profile || !matchesBrowserPlan(policy, input.plan))
    throw new Error("The candidate does not match the authorized browser recipe.");
  const target = policy.replayUrl;
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    chromiumSandbox: true,
  });
  try {
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.route("**/*", async (route) => {
      if (new URL(route.request().url()).origin !== target.origin) {
        await route.abort();
        return;
      }
      const response = await route.fetch({ maxRedirects: 0, timeout: 5_000 });
      if (response.status() >= 300 && response.status() < 400) await route.abort();
      else await route.fulfill({ response });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(4_000);
    const opened = await page.goto(target.href, { timeout: 8_000 });
    if (!opened?.ok() || page.url() !== target.href)
      throw new Error("The browser did not open the approved troubleshooting page.");
    const steps: boolean[] = [];
    for (const { operation, role, name, value } of policy.steps) {
      if (page.url() !== target.href) break;
      const locator = page.getByRole(role, name === undefined ? undefined : { name, exact: true });
      if (operation === "click") await locator.click();
      if (operation === "select" && value !== undefined) await locator.selectOption(value);
      if (operation === "read") {
        await locator.waitFor({ state: "visible" });
        const matching = locator.filter({ hasText: value });
        await matching.waitFor({ state: "visible" });
        if ((await matching.innerText()).trim() !== value) {
          steps.push(false);
          break;
        }
      }
      steps.push(true);
    }
    return { profile: browserPolicyId(policy), replay: randomUUID(), steps };
  } finally {
    await browser.close();
  }
}
