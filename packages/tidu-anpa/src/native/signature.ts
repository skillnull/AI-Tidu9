import {
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { inputRecord } from "./plan.js";

export const signatureNonce = () => randomBytes(32).toString("base64url");
export const validSignatureNonce = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);

export const loadSigningKey = (path: string, privateKey: boolean) => {
  if (!isAbsolute(path)) throw new Error("Use an absolute ANPA signing key path.");
  const key = (privateKey ? createPrivateKey : createPublicKey)(readFileSync(path));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("ANPA signing requires an Ed25519 key.");
  return key;
};

const statement = (route: string, status: number, nonce: string, bytes: Uint8Array) =>
  Buffer.concat([Buffer.from(`ANPA-HTTP-1\n${route}\n${status}\n${nonce}\n`, "utf8"), bytes]);

export const signResponse = (
  key: KeyObject,
  route: string,
  status: number,
  nonce: string,
  bytes: Uint8Array,
) => sign(null, statement(route, status, nonce, bytes), key).toString("base64url");

export const verifyResponse = (
  key: KeyObject,
  route: string,
  status: number,
  nonce: string,
  bytes: Uint8Array,
  signature: string | null,
) => {
  if (
    !signature ||
    !/^[A-Za-z0-9_-]{86}$/u.test(signature) ||
    !verify(null, statement(route, status, nonce, bytes), key, Buffer.from(signature, "base64url"))
  )
    throw new Error("ANPA response signature verification failed.");
};

type DocumentKind = "offline-shard" | "ci-evidence";
const documentRoute = (kind: DocumentKind) => `document:${kind}`;

export const sealDocument = (key: KeyObject, kind: DocumentKind, payload: unknown) => {
  const body = JSON.stringify(payload);
  return {
    kind,
    body,
    signature: signResponse(key, documentRoute(kind), 200, "", Buffer.from(body)),
  };
};

export const openDocument = (key: KeyObject, kind: DocumentKind, value: unknown) => {
  const { kind: actual, body, signature } = inputRecord(value);
  if (actual !== kind || typeof body !== "string" || typeof signature !== "string")
    throw new Error("Invalid signed ANPA document.");
  verifyResponse(key, documentRoute(kind), 200, "", Buffer.from(body), signature);
  return inputRecord(JSON.parse(body));
};
