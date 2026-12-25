import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const cookieName = "__Host-anpa-dashboard";
const browserSecret = /^[A-Za-z0-9_-]{43}$/u;
const adminToken = /^[!-~]{1,512}$/u;
const accountName = /^[a-z0-9][a-z0-9._-]{0,79}$/u;
const ivBytes = 12;
const tagBytes = 16;

/** Session payload for a dashboard login that has no issued credential. */
export const dashboardAccountSecret = (tenant: string, username: string) =>
  JSON.stringify({ tenant, username });

export const dashboardAccountOf = (secret: string) => {
  if (!secret.startsWith("{")) return undefined;
  try {
    const value = JSON.parse(secret) as { tenant?: unknown; username?: unknown };
    if (
      typeof value.tenant !== "string" ||
      typeof value.username !== "string" ||
      !accountName.test(value.tenant) ||
      !accountName.test(value.username) ||
      Object.keys(value).length !== 2
    )
      return undefined;
    return { tenant: value.tenant, username: value.username };
  } catch {
    return undefined;
  }
};

const bindingFrom = (cookies: string | undefined) => {
  const prefix = `${cookieName}=`;
  const value = cookies
    ?.split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith(prefix));
  const binding = value?.slice(prefix.length);
  return binding && browserSecret.test(binding) ? binding : undefined;
};

export const createDashboardSessions = () => {
  const key = randomBytes(32);

  function issue(token: string | undefined, cookies: string | undefined) {
    if (!token || !adminToken.test(token)) return undefined;
    const existing = bindingFrom(cookies);
    const binding = existing ?? randomBytes(32).toString("base64url");
    const iv = randomBytes(ivBytes);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: tagBytes });
    cipher.setAAD(Buffer.from(binding, "ascii"));
    const encrypted = Buffer.concat([cipher.update(token, "ascii"), cipher.final()]);
    return {
      ticket: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url"),
      cookie: existing
        ? undefined
        : `${cookieName}=${binding}; Path=/; Secure; HttpOnly; SameSite=Strict`,
    };
  }

  function open(ticket: unknown, cookies: string | undefined) {
    if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{39,720}$/u.test(ticket)) return undefined;
    const binding = bindingFrom(cookies);
    if (!binding) return undefined;
    const sealed = Buffer.from(ticket, "base64url");
    if (sealed.toString("base64url") !== ticket) return undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, ivBytes), {
        authTagLength: tagBytes,
      });
      decipher.setAAD(Buffer.from(binding, "ascii"));
      decipher.setAuthTag(sealed.subarray(ivBytes, ivBytes + tagBytes));
      const token = Buffer.concat([
        decipher.update(sealed.subarray(ivBytes + tagBytes)),
        decipher.final(),
      ]).toString("utf8");
      return adminToken.test(token) ? token : undefined;
    } catch {
      return undefined;
    }
  }

  return { issue, open };
};
