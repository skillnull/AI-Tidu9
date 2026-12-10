import { endpointUrl } from "../client.js";
import { maxArtifactBytes } from "./files.js";
import { digest, NativeRequestError } from "./plan.js";

export const boundedBody = async (response: Response, limit: number) => {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty upstream response.");
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(parts, size);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Upstream response exceeds its byte limit.");
    }
    parts.push(value);
  }
};

export const objectReader = (origin: string, token: string | undefined) => {
  const base = endpointUrl(origin, false);
  return async (parts: string[], sha256: string) => {
    const response = await fetch(`${base}/${parts.map(encodeURIComponent).join("/")}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new NativeRequestError(
        response.status === 404 ? 404 : 503,
        "ANPA object is unavailable.",
      );
    }
    const bytes = await boundedBody(response, maxArtifactBytes);
    if (digest(bytes) !== sha256)
      throw new NativeRequestError(409, "ANPA artifact digest mismatch.");
    return { sha256, encoding: "base64", content: bytes.toString("base64") };
  };
};
