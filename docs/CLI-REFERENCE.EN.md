# CLI Command Reference

[README](./README.EN.md) · [Examples](./EXAMPLES.EN.md) · [简体中文](./CLI-REFERENCE.md)

## ⚡ Installation and command forms

```bash
npm install -g @skillnull/tidu  # Persistent install; provides the tidu command
tidu setup                      # Configure and offer to restart hosts
tidu --help                   # Top-level help after installation
tidu <command> --help         # Command-specific help
```

`tidu help <command>` is equivalent to `tidu <command> --help`. Help is resolved before execution, so it never starts a service, changes configuration, or triggers login.

## 🧭 Find a command by task

| I want to… | Start here | Then |
| --- | --- | --- |
| Try it for the first time | `tidu setup` | Restart when prompted, then use AI-Tidu9 directly |
| Configure entirely in a terminal | `tidu start --cli` | Follow the five-step interactive wizard |
| Connect installed clients | `tidu setup` | Install connectors while preserving official host models |
| Switch between AI-Tidu9, official, or third-party channels | `tidu channel list` | Execute explicitly with `tidu channel run` |
| Diagnose an unreachable page or unexpected behavior | `tidu doctor` | Use `tidu doctor --json` for a shareable report |
| Edit configuration without activating it | `tidu config set ...` | Add `--activate` only after review |
| Restore or remove everything | `tidu restore` / `tidu uninstall` | Destructive deletion always requires explicit confirmation |

## 📋 Command overview

| Command | Purpose | State change |
| --- | --- | --- |
| `tidu start [--cli]` | Start the service group for the installed edition; optionally enter the terminal wizard | Starts processes; an installed edition cannot switch to the other edition |
| `tidu service [status|start|stop|restart] [service-id|all]` | Inspect or control frontend, CLI, and API services | `status` is read-only; other actions change service state |
| `tidu setup [action]` | Install, verify, repair, update, or uninstall client connectors offline | All actions except `verify` can change client configuration |
| `tidu mcp` | Run the stdio MCP bridge for Agent hosts | No |
| `tidu doctor` | Check runtime, configuration API, and page; optionally print a privacy-safe report | No |
| `tidu clients` | Discover supported local clients | No |
| `tidu clients connect/switch/rollback codex` | Prepare, switch, or roll back native Codex dual modes with same-chat continuation | Yes; the official account and thread stay unchanged and all managed settings are recoverable |
| `tidu channel list/run` | Inspect or invoke AI-Tidu9, official host, and provider channels | No; execution consumes the selected channel's quota |
| `tidu account` | Inspect reusable Codex and Cursor login state | No |
| `tidu account relogin/switch` | Invoke the host's official login or switch flow | Yes, only when explicitly run |
| `tidu config` | Guided configuration or isolated-draft management | `set` saves; only `--activate` changes runtime behavior |
| `tidu uninstall` | Remove AI-Tidu9-owned connectors, profiles, data, and installed content | Yes, requires `DELETE` |
| `tidu restore` | Restore the newest personal-data snapshot | Yes, with confirmation |
| `tidu enterprise recover-admin` | Generate a new administrator key on the server | Yes, with a security audit event |
| `tidu version` | Print the version | No |

## 🩺 Start and diagnose

```bash
tidu start [--cli]
tidu service status [--endpoint <url>]
tidu service <start|stop|restart> <service-id|all> [--endpoint <url>]
tidu doctor [--json] [--endpoint <url>]
tidu mcp [--endpoint <url>]
```

The installed CLI is fixed to its installed edition: personal installations expose personal commands only, while enterprise installations expose enterprise commands only. Only a local repository checkout provides both `-p` and `-e` npm commands. Enterprise edition requires `TIDU_POSTGRES_URL` from the deployment environment. A personal edition connected to enterprise control remains read-only. `doctor` makes no changes; `--json` prints a privacy-safe summary.

Common startup environment variables:

| Variable | Purpose |
| --- | --- |
| `TIDU_HOST`, `TIDU_PORT` | Listen address and port; personal mode defaults to loopback |
| `TIDU_DATABASE_PATH` | Custom SQLite path; lifecycle commands preserve it |
| `TIDU_PROVIDER`, `TIDU_PROVIDER_MODEL` | Optional provider/model override; defaults to the current signed-in Codex or Cursor host model |
| `TIDU_PROVIDER_API_KEY`, `TIDU_PROVIDER_BASE_URL` | Runtime key and endpoint for an OpenAI-compatible provider override |
| `TIDU_POSTGRES_URL` | Enable the enterprise control plane and PostgreSQL task state |
| `TIDU_ENTERPRISE_ADMIN_KEY` | Exchange for a short-lived administrator session when the CLI writes enterprise configuration or controls a running service |
| `TIDU_ENTERPRISE_BOOTSTRAP_KEY` | Enable first-time administrator initialization on the runtime with a credential independent of the employee gateway token |
| `TIDU_EDITION` | Installed runtime edition (`personal` or `enterprise`) |
| `TIDU_ENDPOINT` | Default CLI management URL, equivalent to `--endpoint` |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | Direct OpenAI API channel for CI or hostless environments |
| `DEEPSEEK_API_KEY`, `DEEPSEEK_MODEL` | DeepSeek-compatible channel |
| `DASHSCOPE_API_KEY`, `DASHSCOPE_MODEL` | Alibaba Cloud Model Studio/Qwen channel |
| `ZHIPU_API_KEY`, `ZHIPU_MODEL` | Zhipu GLM channel |
| `MOONSHOT_API_KEY`, `MOONSHOT_MODEL` | Moonshot/Kimi channel |
| `ARK_API_KEY`, `ARK_MODEL` | Volcengine Ark/Doubao channel |
| `HUNYUAN_API_KEY`, `HUNYUAN_MODEL` | Tencent Hunyuan channel |
| `TIDU_CHANNEL_BASE_URL`, `TIDU_CHANNEL_API_KEY`, `TIDU_CHANNEL_MODEL` | Custom OpenAI-compatible channel |

Inject secrets through the current process environment only. Never put them in shell history, configuration files, or `--reason`.

## 🔌 Connectors and clients

```bash
tidu setup [install|verify|repair|update|uninstall] [--endpoint <url>]
tidu clients
tidu clients connect codex [--yes] [--endpoint <url>]
tidu clients switch codex <official|ai-tidu9> [--yes] [--endpoint <url>]
tidu clients rollback codex [--yes]
tidu-codex --install-desktop
tidu-codex --uninstall-desktop
```

The default setup action is `install` and does not require a prestarted runtime. It prepares the native AI-Tidu9 Agent mode and chat continuation for Codex, installs the required transports for other hosts, and starts every service in the installed edition while leaving Official mode active. Use `clients switch codex ai-tidu9` to select “九门赛博提督” and `clients switch codex official` to restore your latest Official model, Provider, and model-catalog selection. When switching to AI-Tidu9, an explicit `--endpoint` or `TIDU_ENDPOINT` prepares that connection within the same transaction; omitting both retains the installed endpoint. Official, company, and custom upstreams remain mutually exclusive AI-Tidu9 configuration choices and never become separate Codex entries. Official Codex remains the authority for account identity, plan, and quota data. AI-Tidu9 keeps only its original installation baseline and latest rollback point.

On macOS with the default home, only AI-Tidu9 mode registers the launcher through `CODEX_CLI_PATH`. You can prepare the launcher explicitly with `tidu-codex --install-desktop`. Switching to Official mode or stopping the service normally restores the previous executable override, or the Codex app default if no override was set. If Official models are already active but the old AI-Tidu9 launcher is still registered, select “Restore Official launch” in the configuration center or run `tidu clients switch codex official` again. If the local HTTP service exits unexpectedly, the next launch through the AI-Tidu9 launcher restores Official startup once it confirms the connection is refused. If Codex is already open when the startup setting changes, quit it fully and reopen it to pick up the change. The application is not closed automatically. Uninstall removes the AI-Tidu9 launcher.

While Codex is still running through the relay, existing chats use official `thread/resume` to apply the selected mode. If a newer server rejects cross-Provider resume, official `thread/fork` and an identifier-only mapping preserve the chat entry. Native retry and automatic compaction still work with continuation, and completed turns are not rewritten. The official CLI still executes commands and handles approvals; the relay does not create a separate conversation store.

Desktop startup organization-settings reads, daemon management, help, and protocol-generation commands run directly through the official CLI, preserving output and exit status. Only persistent stdio app-server sessions enter the recovery relay.

Desktop login and account queries always use the same official process that received the login. AI-Tidu9 execution uses a separate native process without copying official tokens.

Native progress events, command output, and subagent states retain their official items and incremental updates instead of being collapsed into one line. When the official catalog matches the actual host version, protocol-template changes apply automatically on the next turn; in-flight turns remain with their original process. Model execution capabilities still follow AI-Tidu9's effective routing declarations. Incompatible protocol changes require separate verification.

Codex uses a native Provider integration and does not register an AI-Tidu9 MCP server. Official mode retains a dormant AI-Tidu9 Provider definition so historical chats do not fail when loading it. Cursor may use a stdio connector as its transport, but `route_tidu_task` still enters the same Agent kernel used by Codex, CLI, and OpenAI-compatible endpoints; the transport never bypasses planning, capability completion, or verification.

Enterprise servers do not run setup on employee computers or host a separate employee page. After installing the personal edition, an employee enters the administrator-provided company URL under Company access in the local page. Production company URLs must use HTTPS; HTTP is accepted only for loopback development. Company configuration stays read-only and is stored separately from personal drafts and active configuration.

## 👤 Host accounts and login state

```bash
tidu account
tidu account status [codex|cursor]
tidu account relogin [codex|cursor]
tidu account switch [codex|cursor] [--yes]
```

Codex is the default host when none is specified. Status commands show only sanitized output from the official host CLI. AI-Tidu9 never reads or copies host tokens. Only `relogin` and `switch` invoke official host flows; `--yes` skips AI-Tidu9's own switch confirmation.

## 🔀 Dual channels and CI

```bash
tidu channel list [--json] [--endpoint <url>]
tidu channel run tidu --input-file prompt.txt --json
tidu channel run codex --input-file prompt.txt [--model <id>] --json
tidu channel run cursor --input-file prompt.txt --json
tidu channel run qwen --input-file prompt.txt [--model <id>] --json
```

`tidu`, `codex`, and `cursor` select the virtual runtime, official Codex host, and official Cursor ACP respectively. Provider channels are `openai`, `deepseek`, `qwen`, `glm`, `kimi`, `doubao`, and `hunyuan`, plus `custom`. Selection is explicit and a failed channel never silently falls back to another provider.

For CI, prefer a provider API channel and keep its credential in the CI secret store:

```yaml
- name: Run AI-Tidu9 channel
  run: npx @skillnull/tidu channel run qwen --input-file .ci/prompt.txt --json > channel-result.json
  env:
    DASHSCOPE_API_KEY: ${{ secrets.DASHSCOPE_API_KEY }}
    DASHSCOPE_MODEL: qwen-plus
```

Codex and Cursor host channels are intended for developer machines with an existing official login. Headless CI does not reuse desktop credentials. After `tidu setup` and a Cursor restart, its connector transport enters the same AI-Tidu9 Agent kernel.

## ⚙️ Configuration management

```bash
tidu config [--endpoint <url>]
tidu config show [--endpoint <url>]
tidu config set --mode <managed|expert> \
  [--profile <id>] [--name <display-name>] [--activate] [--endpoint <url>]
```

- `config` opens the guided flow.
- `config show` prints the active snapshot and both isolated drafts.
- `config set` requires `--mode` and at least one of `--profile` or `--name`.
- `--activate` saves the draft and activates it after the health check passes and both the draft and active revisions still match. The saved draft is retained if another operation has already changed the active configuration. Omitting it only saves the draft.

## ♻️ Uninstall, restore, and roll back

```bash
tidu uninstall [--confirm DELETE] [--endpoint <url>]
tidu restore [--yes]
```

`uninstall` removes AI-Tidu9 connectors, the dedicated Codex profile and backups, default data, snapshots, and a detected global npm installation. The process mutex file contains no configuration or conversation data and remains in place to prevent concurrent processes from holding different locks. `restore` remains available only for recoverable snapshots created by older versions.

Permanent operations require the full word `DELETE`; automation may pass `--confirm DELETE`. Host accounts, conversations, unrelated plugins or configuration, and custom database paths are preserved.

## 🏢 Enterprise host operation

```bash
TIDU_POSTGRES_URL='<private-url>' \
tidu enterprise recover-admin --reason '<non-secret audit reason>'
```

Run this on a trusted server host for initial setup or recovery. It generates an administrator key, displays it once, and records a security audit event. Supply a non-secret explanation in `--reason`.

## ANPA tool library commands

These commands are available in the standalone `@skillnull/tidu-anpa` package. Set `ANPA_URL` and `ANPA_TOKEN` in the environment to connect to the managed library. [Service setup and concurrency configuration](./ANPA-EVOLUTION.EN.md#shared-tool-library)

| Common command | Purpose |
| --- | --- |
| `tidu-anpa dash [--all]` | Administrators can view tables for CodePlans, tools, tool candidates, desktop capabilities, accounts, API calls, and tasks. Add `--all` for dashboard details. |
| `tidu-anpa plans [<project> <task>]` | List published shared plans. Use the preceding page's project and task cursor for the next page. |
| `tidu-anpa plans show <project> <task>` | Display the steps, acceptance criteria, and version of a shared CodePlan. |
| `tidu-anpa tools [after]` / `tidu-anpa tools show <id> <version>` | List published tools by page or display the purpose, inputs, and outputs of an exact version. |
| `tidu-anpa tools call <id> <version> <inputs.json>` | Invoke an exact version of a server tool. |
| `tidu-anpa tools run <capability> <inputs.json>` | Select an authorized tool by capability. A `continue_in_host` response hands off execution to the authorized host. |
| `tidu-anpa caps [after]` / `tidu-anpa caps --desktop` | Discover shared tool capabilities or browse the team desktop catalog. |
| `tidu-anpa help all` | List every command. Use `tidu-anpa help tools` for a group or `tidu-anpa tools show --help` for a subcommand. |

The files passed to `tools call` and `tools run` contain the input fields declared by the contract. Use `{}` when the tool has no inputs. For example, if a server report tool declares `period: string`, put `{"period":"current"}` in `inputs.json` and run `tidu-anpa tools call report 1.0.0 inputs.json`. Check `tools`, `tools show`, and `caps` for the actual ID, version, execution location, and inputs.

| Command | Purpose |
| --- | --- |
| `tidu-anpa native route <json-file>` | Route a trusted host action with the current target and local tool state. Use the [routing decision](./ANPA-API.EN.md#automatic-host-routing) to return control on failures or denial without automatic replays. |
| `tidu-anpa native observe <json-file>` | Extract scenario workflow and tool candidates from an authorized, accepted observation. |
| `tidu-anpa native tool-candidates [after]` | List the member's private tool candidates by page. |
| `tidu-anpa native tool-candidate <id> [member]` | Inspect a candidate as its owner or assigned independent reviewer. |
| `tidu-anpa native tool-candidate-next` | Claim the next pending candidate as the assigned independent reviewer identity. The service claims items automatically by default. |
| `tidu-anpa native tool-candidate-review <json-file>` | Record the independent review decision and evidence. The service records the decision automatically by default. |
| `tidu-anpa native review-queue [--once]` | Process tool, capability, and plan queues and record decisions from the contract, evidence, content safety, and current plan. One failure does not stop later items. |
| `tidu-anpa native tool-capabilities [after]` | Discover authorized capabilities and their input and output contracts by page. |
| `tidu-anpa native tool-dispatch <json-file>` | Invoke a business capability with `{capability,inputs}`. The response contains the server result or host handoff. |
| `tidu-anpa tool-list [after]` | Page through authorized tool versions. Short form `tidu-anpa tools [after]`. |
| `tidu-anpa native tool-publish <id> <version>` | A maintainer publishes a trusted, staged version to the database. |
| `tidu-anpa native tool-retire <id> <version>` | A maintainer retires the specified version while retaining the original record. |
| `tidu-anpa native network-entry [file.anpa]` | Inspect or save the [tenant network entry](./ANPA-API.EN.md#capability-network-entry) listing enabled plan, tool, and desktop indexes. |
| `tidu-anpa native tool-index [file.anpa] [--after <cursor>]` | Print or save a separate tool index page. |
| `tidu-anpa native capability-index [file.anpa]` | Inspect or export the tenant’s active, published desktop capabilities. |
| `tidu-anpa native capability-import` | A maintainer can import this tenant’s desktop contracts and reviews once from the configured legacy directory. Existing database records remain unchanged. |
| `tidu-anpa native tool-resolve <id> <version> [file.anpa]` | Read the exact version's contract online or inspect an exported page offline. |
| `tidu-anpa native tool-call <json-file>` | Call an authorized tool with `{id,version,inputs}`. |
| `tidu-anpa hosts [status] [host]` | Show MCP registration, handshake and retry status. |
| `tidu-anpa hosts connect [host] [--save-token]` | Configure and verify MCP through the native ANPA package. The optional flag saves an origin-bound member token for the host process. |
| `tidu-anpa native host-link [--watch]` | Report local host connection status to the service. Keep connecting when the service requests repair. `--watch` is carried out by the user resident service. |
| `tidu-anpa native agent [status]` | Run or inspect the user resident service. Install, registration, and API calls check and start that service with throttling. |
| `tidu-anpa native mcp --tools [--http]` | Expose the library to MCP clients. |
| `tidu-anpa native mcp --desktop [--http]` | Register once in a compatible MCP host for [desktop discovery, snapshots, and actions](./ANPA-API.EN.md#mcp-desktop-tools). Requires the target Mac's IPv4 loopback HTTP backend. Can be combined with `--tools`. |

Use `tidu-anpa whoami` to look up your account. Run `tidu-anpa token` (short form `tidu-anpa tok`) for credential sources and configuration paths. The server identity file stores token digests and roles. Obtain an administrator token through your team's authorization process.

Administrators run `tidu-anpa permission` (short form `tidu-anpa perm`) to set a member's role. The prompts collect a hidden administrator token, a username, and a role. Automation can use `tidu-anpa permissions <username> <member|stats|admin>`.

The `dash` footer links to `/v1/anpa/dashboard` on the current service origin. Open it in a browser and enter an ANPA account. A regular account sees CodePlan and Tools and Capabilities. An administrator sees every section. An administrator can expand Host Access on the user list to see each host's connection status for that account. A host that has not reported appears as unreported. After a successful registration, the service stores the connection state and asks the local machine to keep repairing when no host is linked. After the machine is running a client that contains this service, a single API call starts the user resident service with throttling and repairs host access. The `dash` command still uses an administrator credential. [Access after a local, npm, or remote setup](./ANPA-INSTALL.EN.md#open-the-admin-dashboard)

The dashboard groups tools, project tasks, and capabilities. Each tool appears once. An administrator can open Calls on the right to list callers in a separate table. Open a group's drawer to switch versions. A CodePlan task also offers its retained release history in the drawer.

Run `tidu-anpa users` for the tenant's business users and roles. Use `tidu-anpa users --ops` to list server operations accounts separately. When remote control is enabled, use `tidu-anpa service <status|start|stop|restart>` to manage the deployment. The command-line dashboard and user list require a tenant administrator. The web dashboard follows the signed-in account's role. Service control requires an administrator configured in the server identity file for the control tenant. `dash`, `users`, and `service` accept an absolute `ANPA_ADMIN_TOKEN_FILE` path to a private file owned by the current user, or `ANPA_TOKEN`. The existing profile may supply a credential, and an interactive terminal can prompt for hidden input. [Enable remote control](./ANPA-INSTALL.EN.md#remote-control-for-docker-deployments)

Existing scripts may keep using `shared-index`, `tool-list`, and `dashboard` or retain the `native` prefix where supported.

The CLI tables show each CodePlan, tool, candidate, and desktop capability with its stage and time. Times are shown in Beijing time. The tool table description states the purpose, shared capability, execution location, and input and output fields. The CodePlan section shows the processing queue and blockers reported by the service. Add `--all` to see the steps, acceptance criteria, tool invocation commands, and usernames returned by the dashboard. The tool candidate table shows the submitting account and its most recently shared Git username. An unavailable Git name appears as `–`. The user list shows each account's latest activity time.

Task and API call summaries cover business accounts. Total API calls include successful, failed, and throttled calls. If the service supplies only the number of daily aggregates, the table displays that count.

The verification stage shows whether a verifier is polling, whether drafts await assignment, and reported blockers such as missing policy, pending evidence, and replay failures. Tool candidates awaiting an independent reviewer identity appear as unassigned. By default the service claims items and records a decision from the contract, evidence, content safety, and current plan.

The browser troubleshooting row shows hook intake, storage, verification, replay, publication, and blockers. Published browser tools appear in `native tool-list` and `native tool-capabilities`. A capability marked `execution:"host"` uses the authorized local browser. [Browser troubleshooting policy](./ANPA-API.EN.md#learn-from-browser-troubleshooting)

Use `tidu-anpa native analytics <calls|tasks|users|storage|compare> [query.json]` for analytics. The `stats` role can read call and task totals. User-level reports require `admin`. Maintainers can query storage and window comparisons. [Analytics definitions](./ANPA-EVOLUTION.EN.md#anpa-analytics) · [ANPA HTTP API reference](./ANPA-API.EN.md)

## ℹ️ Version, help, and exit codes

```bash
tidu version
tidu --version
tidu -v
tidu help
tidu help config
tidu config set --help
```

Success returns exit code `0`. Invalid arguments, failed diagnostics, unhealthy connectors, and rejected safety checks return a non-zero code. Automation should inspect the exit code instead of matching output text alone.
