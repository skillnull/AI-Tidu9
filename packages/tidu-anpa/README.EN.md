# Tidu ANPA

[简体中文](./README.md) · [AI-Tidu9](../../docs/README.EN.md#tidu-anpa)

Tidu ANPA learns from authorized tasks and demonstrations. Independently verified CodePlans and tool capabilities can be reused within their approved scope. A macOS demonstration is one input to capability learning. A desktop demonstration starts as a private candidate and can be reused after local verification. With the member's consent, the team can review and publish the action contract. [ANPA usage guide](https://github.com/skillnull/AI-Tidu9/blob/main/docs/ANPA-EVOLUTION.EN.md)

## Install and try

Requires Node.js 22.14 or later. Install the standalone `@skillnull/tidu-anpa` package using [direct npm installation](../../docs/ANPA-INSTALL.EN.md#a-install-directly-from-npm) or [local packaging and remote deployment](../../docs/ANPA-INSTALL.EN.md#b-build-locally-and-deploy-remotely).

Run `tidu-anpa serve` in the first terminal. It listens on `127.0.0.1:9651` by default. In another terminal, run `tidu-anpa native connect` to check reachability or `tidu-anpa native demo` to verify a synthetic sample. The demo calls no model, stores no data, and requires no team token. For a remote service, use `ANPA_URL` or the HTTPS origin preset in the artifact. Reading shared plans requires a separate ANPA member token, `ANPA_TOKEN`.

## Connect a host

- **Native CLI:** in the target workspace, run `tidu-anpa native install <project> <task-type> --preview`, then remove `--preview` to confirm interactively. The installer configures supported hosts only. Terminal authorization prompts depend on the host's capabilities.
- **MCP or custom agent:** run `tidu-anpa native mcp` for stdio or `tidu-anpa native mcp --http` for local Streamable HTTP with a separate `ANPA_MCP_TOKEN`. A custom agent should fetch plans, surface authorization, and report independently verified results from its own task lifecycle.
- **Non-interactive CLI:** set `input: "cli"` in the capability file and run `tidu-anpa native run <project> <task-type> <goal>`. Use `native preflight` or `anpa_preflight` to check authorization without executing steps. An independent verifier can be configured separately; evidence reporting is off by default.

Use `native network-entry` to discover enabled tenant catalogs and `native entry` to read the compatible shared plan entry offline. Add `--tools` for shared MCP tools and `--desktop` on the target Mac for [desktop tools](https://github.com/skillnull/AI-Tidu9/blob/main/docs/ANPA-API.EN.md#mcp-desktop-tools). Deploy business adapters separately and publish tenant records on the server.

## Team workflow platform compatibility

Compatibility commands still connect to the existing `tidu-team-server`; it is not required to run standalone Tidu ANPA. Set the service address explicitly or use an internal artifact with a preset address and project. The team workflow platform always uses a separate `AI_NATIVE_TOKEN`. See the [team workflow platform guide](../../docs/TEAM-AGENT.EN.md).

```bash
tidu-anpa --help
```
