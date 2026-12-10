import { isAbsolute } from "node:path";
import { endpointUrl, required } from "../client.js";
import { readObject } from "./files.js";
import { boundedBody } from "./http-storage.js";
import { digest, inputRecord, key } from "./plan.js";

export const directoryIdentity = (env: NodeJS.ProcessEnv) => {
  if (env.ANPA_DIRECTORY_ORIGIN === undefined) return undefined;
  const origin = endpointUrl(env.ANPA_DIRECTORY_ORIGIN, false);
  const policyPath = required(env.ANPA_DIRECTORY_POLICY_FILE, "ANPA_DIRECTORY_POLICY_FILE");
  const serviceToken = required(env.ANPA_DIRECTORY_SERVICE_TOKEN, "ANPA_DIRECTORY_SERVICE_TOKEN");
  if (!isAbsolute(policyPath)) throw new Error("Use an absolute directory policy path.");
  let active = 0;
  return async (token: string) => {
    if (active >= 8) throw new Error("Directory introspection is busy.");
    active++;
    try {
      const policy = await readObject(policyPath);
      const response = await fetch(`${origin}/introspect`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(2_500),
        headers: {
          authorization: `Bearer ${serviceToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ token }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Directory introspection failed.");
      }
      return mapDirectoryActor(
        policy,
        JSON.parse((await boundedBody(response, 16_384)).toString("utf8")),
      );
    } finally {
      active--;
    }
  };
};

export const mapDirectoryActor = (
  policy: Record<string, unknown>,
  value: unknown,
  now = Date.now(),
) => {
  const claims = inputRecord(value);
  if (
    typeof policy.issuer !== "string" ||
    typeof policy.audience !== "string" ||
    typeof policy.group !== "string"
  )
    throw new Error("Invalid directory membership policy.");
  if (
    claims.active !== true ||
    claims.iss !== policy.issuer ||
    !(
      claims.aud === policy.audience ||
      (Array.isArray(claims.aud) && claims.aud.includes(policy.audience))
    ) ||
    typeof claims.exp !== "number" ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp <= now / 1000 ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    claims.sub.length > 512 ||
    !Array.isArray(claims.groups) ||
    !claims.groups.includes(policy.group)
  )
    return undefined;
  const user = `dir-${digest(JSON.stringify([policy.issuer, claims.sub]))}`;
  return { tenant: key(policy.tenant), user, role: "owner" as const };
};
