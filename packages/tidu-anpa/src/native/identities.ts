import { readFileSync } from "node:fs";
import { record } from "../client.js";
import { configuredScopes, inputRecord, key, type scope, unassignedReviewer } from "./plan.js";

export type Actor = {
  tenant: string;
  user: string;
  role: "owner" | "reviewer" | "maintainer" | "verifier";
  /** Explicit administrator in the server's private identity configuration. */
  bootstrapAdmin?: true;
  scopes?: ReturnType<typeof scope>[];
};

export const loadActors = (path: string) => {
  const actors = new Map<string, Actor>();
  for (const [hash, value] of Object.entries(record(JSON.parse(readFileSync(path, "utf8"))))) {
    const actor = record(value);
    if (
      !/^[a-f0-9]{64}$/u.test(hash) ||
      actor.user === unassignedReviewer ||
      (actor.role !== "admin" &&
        actor.role !== "owner" &&
        actor.role !== "reviewer" &&
        actor.role !== "maintainer" &&
        actor.role !== "verifier")
    ) {
      throw new Error("Invalid ANPA identity configuration.");
    }
    let scopes: Actor["scopes"];
    if (actor.role === "verifier") {
      if (!Array.isArray(actor.scopes) || !actor.scopes.length || actor.scopes.length > 128)
        throw new Error("ANPA verifier requires an explicit list of publication scopes.");
      scopes = actor.scopes.flatMap((item) => configuredScopes(inputRecord(item)));
      if (
        scopes.length > 128 ||
        new Set(scopes.map((item) => JSON.stringify(item))).size !== scopes.length
      )
        throw new Error("Too many or duplicate ANPA verifier scopes.");
    }
    actors.set(hash, {
      tenant: key(actor.tenant),
      user: key(actor.user),
      role: actor.role === "admin" ? "owner" : actor.role,
      ...(actor.role === "admin" ? { bootstrapAdmin: true as const } : {}),
      ...(scopes ? { scopes } : {}),
    });
  }
  if (!actors.size) throw new Error("ANPA requires at least one authorized identity.");
  return actors;
};
