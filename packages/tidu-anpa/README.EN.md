# Tidu ANPA

[简体中文](./README.md) · [AI-Tidu9](../../docs/README.EN.md#tidu-anpa)

**Continuously Evolving AI Native x Personal Agent**

Tidu ANPA (AI Native Personal Agent) learns from real tasks and turns verified business methods into CodePlans that work across models. Teams can keep their existing hosts and models, use the same acceptance criteria in validated scenarios, and refine their methods with new verification evidence to reduce repeated inference and rework.

## Install and try

Requires Node.js 22.14 or later. Install the standalone `@skillnull/tidu-anpa` package using [direct npm installation](../../docs/ANPA-INSTALL.EN.md#a-install-directly-from-npm) or [local packaging and remote deployment](../../docs/ANPA-INSTALL.EN.md#b-build-locally-and-deploy-remotely).

Run `tidu-anpa serve` in the first terminal. It listens on `127.0.0.1:9651` by default. In another terminal, run `tidu-anpa native connect` to check reachability or `tidu-anpa native demo` to verify a synthetic sample. The demo calls no model, stores no data, and requires no team token. For a remote service, use `ANPA_URL` or the HTTPS origin preset in the artifact. Reading shared plans requires a separate ANPA member token, `ANPA_TOKEN`.

## Connect a host

- **Native CLI:** in the target workspace, run `tidu-anpa native install <project> <task-type> --preview`, then remove `--preview` to confirm interactively. The installer configures supported hosts only. Terminal authorization prompts depend on the host's capabilities.
- **MCP or custom agent:** run `tidu-anpa native mcp` for stdio or `tidu-anpa native mcp --http` for local Streamable HTTP with a separate `ANPA_MCP_TOKEN`. A custom agent should fetch plans, surface authorization, and report independently verified results from its own task lifecycle.
- **Non-interactive CLI:** set `input: "cli"` in the capability file and run `tidu-anpa native run <project> <task-type> <goal>`. Use `native preflight` or `anpa_preflight` to check authorization without executing steps. An independent verifier can be configured separately; evidence reporting is off by default.

The installed package includes `entry.anpa`. Run `tidu-anpa native entry` to view it offline or `tidu-anpa native entry entry.anpa` to export a copy. After connecting to the team service, use `tidu-anpa native shared-index` to list the shared plans available to your member identity. Use `tidu-anpa native resolve entry.anpa <project> <task-type>` to retrieve a plan online. After a release or rollback, the next CLI or MCP plan lookup syncs the active version.

Use `native --profile <name>` to switch between host profiles. `native feedback-retry` retries only explicitly enabled shared verification reports. See the [Tidu ANPA usage guide](../../docs/ANPA-EVOLUTION.EN.md).

The tenant library stores tools separately by name and version for reuse by multiple CodePlans. Other clients can discover tools with `tidu-anpa native tool-list` or invoke them through `tidu-anpa native mcp --tools`. Browser or desktop operations run through authorized adapters configured by the deployment operator. See the [shared tool library](../../docs/ANPA-EVOLUTION.EN.md#shared-tool-library).

## Team workflow platform compatibility

Compatibility commands still connect to the existing `tidu-team-server`; it is not required to run standalone Tidu ANPA. Set the service address explicitly or use an internal artifact with a preset address and project. The team workflow platform always uses a separate `AI_NATIVE_TOKEN`. See the [team workflow platform guide](../../docs/TEAM-AGENT.EN.md).

```bash
tidu-anpa --help
```
