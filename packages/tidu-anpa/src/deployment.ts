import { readFileSync } from "node:fs";
import { record } from "./client.js";

export const packageManifest = record(
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
);

export const defaultPackageCommand = "tidu-anpa";

export const isPackageCommand = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 48 &&
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-anpa$/u.test(value);

const bin = packageManifest.bin;
const commands =
  typeof bin === "object" && bin !== null && !Array.isArray(bin) ? Object.keys(bin) : [];
const configuredCommand =
  packageManifest.anpaCommand ??
  packageManifest.tiduAnpaCommand ??
  (commands.length === 1 ? commands[0] : undefined);

export const packagedNativeDefaults = packageManifest.anpaNative ?? packageManifest.tiduAnpaNative;
export const packagedLegacyDefaults = packageManifest.anpa ?? packageManifest.tiduAnpa;
export const packagedCacheMode = packageManifest.anpaCache ?? packageManifest.tiduAnpaCache;
export const packageCommand = isPackageCommand(configuredCommand)
  ? configuredCommand
  : defaultPackageCommand;
