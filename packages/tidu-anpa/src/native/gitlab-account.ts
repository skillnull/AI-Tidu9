import { record } from "../client.js";
import { NativeRequestError } from "./plan.js";

export type GitLabHint = {
  /** GitLab instance as an identity namespace, never an ANPA API destination. */
  origin: string;
  /** GitLab account handle, independent of the local Git author name. */
  username: string;
};

export const isGitLabUsername = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/u.test(value) &&
  !/^(?:glpat-|gh[pousr]_|sk-|anpa_kit_)/iu.test(value);

/** Some internal instances use HTTP. This origin is only account metadata. */
export function gitLabOrigin(value: unknown) {
  if (typeof value !== "string" || value.length > 255 || /[\p{Cc}\s]/u.test(value))
    throw new Error("Invalid GitLab instance origin.");
  const url = new URL(value);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error("Invalid GitLab instance origin.");
  }
  return url.origin;
}

export function gitLabHint(value: unknown): GitLabHint {
  try {
    const { origin, username, ...otherFields } = record(value);
    if (Object.keys(otherFields).length || !isGitLabUsername(username))
      throw new Error("Invalid GitLab account.");
    return { origin: gitLabOrigin(origin), username };
  } catch {
    throw new NativeRequestError(400, "Invalid ANPA GitLab account hint.");
  }
}
