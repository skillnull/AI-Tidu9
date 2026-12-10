import { readFileSync } from "node:fs";
import { record } from "./client.js";

export const packageManifest = record(
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
);

export const packageCommand =
  typeof packageManifest.tiduAnpaCommand === "string"
    ? packageManifest.tiduAnpaCommand
    : "tidu-anpa";
