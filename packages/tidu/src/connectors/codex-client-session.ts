import { fileURLToPath } from "node:url";
import {
  installCodexDesktopProxy,
  removeCodexDesktopProxy,
  switchCodexDesktopProxy,
} from "../clients/codex-desktop.js";
import { createCodexClientProxy } from "./codex-client-proxy.js";

/** Loads recovery and desktop management only for commands that need those capabilities. */
export const runCodexClientSession = async (
  command: string,
  args: string[],
  entryUrl: string,
): Promise<void> => {
  if (args[0] === "--install-desktop") {
    const { inspectCodexClientConfiguration } = await import("../clients/configuration.js");
    const status = inspectCodexClientConfiguration();
    const managed = status.activeMode === "ai-tidu9";
    const result = installCodexDesktopProxy({
      realCommand: command,
      nodeCommand: process.execPath,
      entryPath: fileURLToPath(entryUrl),
      nodeArguments: entryUrl.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [],
      endpoint: status.endpoint ?? undefined,
      activate: managed,
    });
    if (!managed) result.requiresAppRestart = switchCodexDesktopProxy(false);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (args[0] === "--uninstall-desktop") {
    removeCodexDesktopProxy();
  } else if (args[0] === "--recover-offline-desktop") {
    const { recoverOfflineCodexDesktop } = await import("../clients/configuration.js");
    const endpoint = args[1];
    process.exitCode =
      endpoint !== undefined && (await recoverOfflineCodexDesktop(endpoint)) ? 0 : 1;
  } else {
    const proxy = createCodexClientProxy({
      launch: { command, arguments: args, environment: process.env },
      input: process.stdin,
      output: process.stdout,
      errorOutput: process.stderr,
      ...(process.env.TIDU_CODEX_RECOVERY_PROVIDER === undefined
        ? {}
        : { managedProvider: process.env.TIDU_CODEX_RECOVERY_PROVIDER }),
    });
    process.once("SIGTERM", () => {
      void proxy.close();
    });
    process.once("SIGINT", () => {
      void proxy.close();
    });
    proxy.process.once("exit", (code) => {
      process.exitCode = code ?? 1;
    });
  }
};
