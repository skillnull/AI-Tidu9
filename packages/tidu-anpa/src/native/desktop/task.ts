import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NativeRequestError } from "../plan.js";

/** Only the device itself can issue and redeem the browser delegation. */
export const isDeviceRequest = (request: IncomingMessage) =>
  request.headers.host === `127.0.0.1:${request.socket.localPort}` &&
  request.socket.remoteAddress === "127.0.0.1" &&
  !Object.keys(request.headers).some(
    (header) => header === "forwarded" || header.startsWith("x-forwarded-"),
  );

export type Delegation = {
  /** Non-sensitive request displayed by the local browser. */
  goal: string;
  /** Application and operation used for all approved choices. */
  application: string;
  action: string;
  /** Absolute expiry inherited from the single-use snapshot. */
  expires: number;
  /** Only these preauthorized choices can be selected. */
  choices: { name: string; run: () => Promise<unknown> }[];
  /** A fresh snapshot invalidates previous browser views. */
  current: () => boolean;
};
const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const prefix = "/desktop/tasks/";
const page = (content: string) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>桌面任务</title>
<style>body{margin:auto;max-width:38rem;padding:12vh 1.5rem;color:#173037;background:#f3f7f6;font:1rem/1.6 system-ui}
main{background:white;border:1px solid #cddcda;border-radius:18px;padding:2rem;overflow-wrap:anywhere}
p{color:#49635e}h1{font-size:1.4rem}form{display:flex;gap:.7rem;flex-wrap:wrap}button{font:inherit;min-width:4rem;padding:.6rem 1.2rem;color:white;background:#07685c;border:0;border-radius:10px;cursor:pointer}
button:hover{background:#065047}button:focus-visible{outline:3px solid #0d7371;outline-offset:3px}</style>
<main>${content}</main></html>`;

/** The local page exposes a single choice, never a member credential or a general tool proxy. */
export function createDesktopTasks() {
  let pending: { path: string; task: Delegation; csrf: string } | undefined;
  function issue(task: Delegation, port: number) {
    const path = prefix + randomUUID();
    pending = { path, task, csrf: randomUUID() };
    return {
      url: `http://127.0.0.1:${port}${path}`,
      expiresAt: new Date(task.expires).toISOString(),
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const host = `127.0.0.1:${request.socket.localPort}`;
    const send = (status: number, content: string) => {
      response.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // A no-referrer form POST can have an opaque Origin. Keep strict origin checks.
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
      });
      response.end(page(content));
    };
    const entry = pending;
    const valid = () =>
      entry && entry === pending && entry.task.expires > Date.now() && entry.task.current();
    if (!entry || request.url !== entry.path || !isDeviceRequest(request) || !valid())
      return send(410, "任务已失效。本次请求未执行。");
    const { task, csrf } = entry;
    if (request.method === "GET") {
      const buttons = task.choices
        .map(
          ({ name }, index) =>
            `<button type="submit" name="choice" value="${index}">${escapeHtml(name)}</button>`,
        )
        .join("");
      return send(
        200,
        `<p>${escapeHtml(task.application)}</p>
        <h1>${escapeHtml(task.goal)}</h1><p>选择一项后立即在应用中执行一次。请以应用回读结果为准。</p>
        <form method="post"><input type="hidden" name="csrf" value="${csrf}">${buttons}</form>`,
      );
    }
    const size = Number(request.headers["content-length"]);
    if (
      request.method !== "POST" ||
      request.headers.origin !== `http://${host}` ||
      request.headers["content-type"] !== "application/x-www-form-urlencoded" ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 128 ||
      request.headers["transfer-encoding"]
    )
      return send(403, "请求无效，未执行。");
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const args = new URLSearchParams(body);
    const choice = args.get("choice");
    if (args.size !== 2 || args.get("csrf") !== csrf || !choice || !/^[0-7]$/u.test(choice))
      return send(403, "请求无效，未执行。");
    const selection = task.choices[Number(choice)];
    if (!selection || !valid()) return send(410, "任务已失效。本次请求未执行。");
    pending = undefined;
    try {
      const result = await selection.run();
      if (
        result &&
        typeof result === "object" &&
        "status" in result &&
        result.status === "tool_executed" &&
        "outputs" in result &&
        result.outputs &&
        typeof result.outputs === "object" &&
        "actions" in result.outputs &&
        result.outputs.actions === 1 &&
        "verified" in result.outputs &&
        result.outputs.verified === true
      )
        return send(200, `<h1>已验证</h1><p>应用状态已按预期改变。</p>`);
      return send(422, "结果未验证。请核对应用状态，勿重复操作。");
    } catch (error) {
      return send(
        error instanceof NativeRequestError ? error.status : 503,
        "结果未验证。请核对应用状态，勿重复操作。",
      );
    }
  }
  return { issue, handle, prefix };
}
