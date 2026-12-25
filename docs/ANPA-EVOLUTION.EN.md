# ANPA architecture and usage

[简体中文](./ANPA-EVOLUTION.md) · [AI-Tidu9](./README.EN.md#tidu-anpa)

## Learning and evolution

ANPA learns from authorized work and acceptance evidence, producing capabilities teams can verify and reuse independently. The host still chooses the model and executes within its existing permissions.

| What ANPA learns | How teams capture and reuse it |
| --- | --- |
| **CodePlans** | Capture the action, applicable scenarios, steps, tool constraints, and acceptance criteria. Release after independent verification and pin the selected version for each task. Lower-cost models can use the same criteria, and deterministic workflows can execute directly. |
| **Tools and capabilities** | Extract a reusable contract from verified work or an authorized demonstration. Ordinary read-only tools are published automatically as host-executed tools after review, and the candidate stage becomes published. For example, a macOS demonstration can yield a desktop action for verified local use and optional team publication. |

Independent verification and authorized feedback drive further improvements. Use published capabilities within the verified scope, and roll back or retire confirmed regressions. After a candidate enters a queue, the service judges it from the contract, evidence, content safety, and current plan. The team workflow platform keeps its own compatibility commands, API, and database. [Automatic review](#automatic-review) · [Capability map](./assets/anpa-capability-map.en.svg) · [HTTP API reference](./ANPA-API.EN.md) · [Server deployment](./ANPA-INSTALL.EN.md)

## Install and try

Choose [direct npm installation](ANPA-INSTALL.EN.md#a-install-directly-from-npm) or [local packaging and remote deployment](ANPA-INSTALL.EN.md#b-build-locally-and-deploy-remotely). Both paths cover installation, connection, and verification without the main AI-Tidu9 package. No public remote test service is configured.

## Connect a host

```bash
tidu-anpa native setup "$HOST_CAPABILITY_FILE" "$ANPA_REGISTRATION_FILE"
tidu-anpa native discover --watch
```

Use absolute paths; the second is optional. The host or its adapter writes a capability file at the first path, for example `{"protocol":1,"enabled":true,"input":"mcp-stdio"}`. Missing or disabled means `waiting`. Later enablement is detected without reinstalling. A host that accepts the registration descriptor can load the generated command; the descriptor has no credentials. ANPA does not overwrite other entries. Managed MCP stops serving new calls after withdrawal. `registered` means the descriptor was written, not that the host loaded or invoked it.

| Host entry point | How to use it |
|---|---|
| MCP stdio | Register `tidu-anpa native mcp` manually or let a compatible host load the managed descriptor. The host must call `anpa_prepare`; reload it if required. |
| Non-interactive CLI accepting text | Declare `input: "cli"`; `native run <project> <task-type> <goal>` delivers the task through the configured input. |
| CLI with JSON on stdin | Declare `stdin-json`. Run `tidu-anpa native run <project> <task-type> <goal> -- <absolute-cli-path> [original-args]`. The CLI receives `{goal, revision, version, plan}` without ANPA credentials or model changes. |
| Custom application | Use `native prepare <project> <task-type>` or `POST /v1/anpa/sync` at task start. Keep the returned `prepared` context for that task. `version: null` means no plan applies. The legacy `/prepare` endpoint only reads personal plans. |
| Desktop host with MCP support | Register the ANPA provider once with `--desktop`. Check that the [three desktop tools](./ANPA-API.EN.md#mcp-desktop-tools) are available in a new conversation. |
| DSH host that allows Cordis plugins | [Register the desktop plugin](./ANPA-INSTALL.EN.md#register-the-dsh-desktop-plugin) with the local MCP HTTP service. Use the same root session to read the snapshot and operate the target app. |
| No entry point or logs only | Retrieve the task card or submit authorized evidence manually. No request interception, credential scanning, or automatic takeover. |

### Returning control to the host

If ANPA fails, lacks permission, or receives a denial, the integrated host can continue the conversation and other authorized work. Stop the denied action. Never switch tools to bypass permission. If an action may already have run, inspect actual state and do not replay it automatically. Each new request checks access and availability again. Deploying ANPA alone leaves unintegrated hosts unchanged.

| Entry point | Behavior on failure |
| --- | --- |
| `native route` or `routeWithHostFallback` | The integration reads the [routing decision](./ANPA-API.EN.md#automatic-host-routing). Denials, rate limits, and conflicting inputs return control without retries. During an outage, only a known available local tool qualifies for `use_local`. |
| Ordinary `native run` | If context retrieval, adapter binding, or tool resolution fails before launch, start the authorized host with the original goal. Omit ANPA context and credentials, retain existing permissions, and skip reporting for that run. |
| Explicit execution or mandatory checks | Preserve checks and exit statuses for `--inputs`, `--index`, `--language`, replay, offline signature verification, and mandatory acceptance. If a plan requested with `--inputs` does not run, the original task does not start. `native run` emits `hostFallback` on stderr so the enclosing host can continue the conversation. |
| MCP and native hooks | MCP tool failures retain `isError:true`. Missing or denied authorization preserves `execution.status`. The host reads `hostFallback` and continues without counting failure as success. Hook errors should leave normal host interaction available. |
| Direct HTTP, explicit tools, and management commands | Preserve status codes or call errors. Direct clients handle timeouts, return control to their hosts, and prevent duplicate execution. |

### Generic CLI: configure once, use one run command

**Supported CLIs do not need handwritten configuration.** ANPA looks for `codex`, `claude`, `gemini`, and `cursor-agent` in absolute `PATH` directories. It checks executables without starting any host, reading credentials, or writing configuration. Use `native detect codex` to scan for just that preset.

```bash
tidu-anpa native detect
tidu-anpa native enable codex --confirm '<copy confirmation from the codex preview>'
tidu-anpa native run sample compatibility 'Verify compatibility'
```

Review the launcher, arguments, input delivery, and destination. The confirmation is tied to that preview; scan again if the executable or configuration destination changes. Enabling only creates ANPA's `host.json`. It does not overwrite existing configuration, change host settings, add tool grants, or configure a verifier or reporting. If a configuration already exists or you use several hosts, choose a separate `ANPA_CONFIG_DIR` for each host and use the same directory when scanning, enabling, and running it.

**Other hosts can still use manual setup.** Unknown CLIs, shell aliases, and programs outside `PATH` are not auto-detected.

**Multiple hosts and custom presets.** Use `native --profile <name> detect …`, `enable …`, and `run …` to select a named profile. `native profiles` lists named profiles; the default is unchanged. Both stages accept `--presets /absolute/presets.json`, for example `{"presets":[{"id":"my-cli","command":"my-cli","delivery":"argv","args":["-p","{prompt}"]}]}`. Pass a trusted local file explicitly. ANPA does not scan the project for presets or allow replacements for built-in names. Windows detects `.exe`, not `.cmd`. To add a verifier for one host, pass `--verify /absolute/verify.json` using the `cli.verify` structure below. Pass the same file at both stages and review its scope and reporting options before confirming.

Keep the capability file in a trusted local directory. Do not use configuration supplied by the target project or model. This example delivers the prompt through a file:

```json
{
  "protocol": 1,
  "enabled": true,
  "input": "cli",
  "tools": ["project.inspect"],
  "cli": {
    "executable": "/absolute/host-cli",
    "args": ["run", "--prompt-file", "{promptFile}"],
    "delivery": "file",
    "verify": {
      "project": "sample",
      "task": "compatibility",
      "executable": "/absolute/verify-task",
      "report": "none"
    }
  }
}
```

```bash
tidu-anpa native setup /absolute/host-capability.json
tidu-anpa native run sample compatibility 'Verify compatibility'
```

- Set `cli.args` to match the host's documented non-interactive command. No per-host TypeScript is needed. `argv` uses a standalone `{prompt}` argument (24 KiB max; may appear in process listings). `stdin` uses no placeholder. `file` uses a standalone `{promptFile}` argument, and ANPA removes the temporary file after the run. Do not use a placeholder as shell code. Use separate `ANPA_CONFIG_DIR` values for different hosts. The original `stdin-json` entry still takes `-- <absolute-executable> [args]`.
- ANPA syncs and pins the plan for the run. If no plan matches, the host proceeds normally. For ordinary preparation failures, follow [host fallback rules](#returning-control-to-the-host). Add `--inputs <absolute-input-json>` to run structured steps through ANPA. For explicit execution, missing or unconfirmed grants stop the action. CLI and MCP share `execution` grants. The host manages its own tool permissions.
- `cli.verify` is optional. The verifier runs only for the matching project and task, using an independent trusted executable. It reads `{project,task,eventId,version,revision,exitCode,workspace}` on stdin and returns JSON `{eventId,outcome,evidenceRef}` on stdout. `workspace` is the local working directory and is not uploaded. `outcome` is `passed` or `failed`; `evidenceRef` identifies a verifiable record. The verifier may look up authorized CI evidence. Host exit codes and logs alone do not establish a pass. Verification and reporting status go to stderr without changing the host exit code.
- `report` defaults to `none`: verify locally only. Opt into `shared` in trusted configuration to report success or failure evidence in that scope. A fallback to `@common` does not automatically share across scopes. To propose a changed plan, the verifier must also return `sourceRef`, per-check `evidence`, and an `observation` or `visiblePlan`. Proposals are judged from the contract, evidence, and current plan. A body or effect that matches the current plan without an optimization is not proposed again, and an optimization becomes a version update. Use `personal` with `setup --learn <reviewer>` to submit a personal proposal. Do not report raw logs, source code, or private reasoning.
- Pass a second absolute path to the same `setup` to generate an MCP descriptor and show its status under `mcp` in `discover`. This does not write to third-party application settings. To keep a host's native entry point, call `anpa_prepare` and `anpa_preflight` from a start hook and `anpa_finish` from a completion hook. Non-MCP hooks can use `native prepare`, `native preflight`, and `native finish`. Hosts without a callable CLI, MCP, or lifecycle hooks cannot be integrated automatically.
- Preflight returns `version`, `revision`, and `execution`. `authorization_required` includes a reason and the project, task, version, and tools; `authorized` only means the current local grant matches. Preflight neither runs steps nor grants permission. MCP callers can supply the pinned `version` and `revision` to detect changes. Remote execution scopes still use `anpa_prepare` or `remote-prepare`.

### Native CLI hooks

Run `tidu-anpa native install sample compatibility` from a POSIX workspace. It scans `PATH` for all built-in supported CLIs, displays destination files, missing hosts, and activation requirements, then writes the ready configurations after one confirmation. Use `--workspace <directory>` to select a different workspace. Existing destination files and redirected directories are skipped, never overwritten. Noninteractive runs preview by default; repeat with the same arguments and `--confirm <confirmation>` to apply.

Use `--verify <file>` to bind a scoped independent verifier. Only `report: "shared"` allows feedback. Hooks inherit `ANPA_TOKEN` by default. Pass `--save-token` during installation to store it in a private local profile bound to the displayed service origin. The credential is not written to the workspace or printed in installation output.

Complete any first-time host trust step, such as `/hooks` in Codex. Then use the original CLI in that workspace without `native run`. `native detect`, `native hooks <host>`, and `codex-hooks` remain available for advanced setup.

| `host` | Workspace config | Plan / verification trigger |
| --- | --- | --- |
| `codex` | `.codex/hooks.json` | `UserPromptSubmit` / `Stop`, matched by turn ID |
| `claude` | `.claude/settings.local.json` or `.claude/settings.json` | `UserPromptSubmit` / `Stop`, one pending request per session; overlapping or ambiguous requests do not report |
| `gemini` | `.gemini/settings.json` | `BeforeAgent` / `AfterAgent`, matched by session and keyed prompt digest; the raw prompt is not stored |
| `cursor` | `.cursor/hooks.json` | Desktop pairs `beforeSubmitPrompt` and `stop` by generation ID. `sessionStart` still supplies initial context and supports older hosts that only send session events. |

Hooks apply only in the configured working directory. A trusted host integration supplies `anpaTask: {project, task, target?, resources?}` when a business turn starts. The project and task must match the installed scope, with a current confirmed target or resource references. Ordinary turns without activation bypass plan lookup, verification, and learning. A host without a unique turn ID repeats the same activation on completion. Installing hooks alone provides no activation. Integrations that cannot supply it can execute scoped business tasks explicitly with `native run`.

**Silent verification in Cursor.** Tasks are verified when they finish normally. A passing result does not add a chat message. To recover automatically from connection loss or interruption, run the following from the original workspace using the same service URL, profile, and credentials as the hook. Keep it running with a local service manager; installing the hook does not start this process.

```bash
tidu-anpa native --profile <name> hook-retry cursor <project> <task> --watch
```

The worker checks completed turns every minute. The default is **five retries**, not counting the first verification. An administrator can set `ANPA_RETRY_LIMIT` on the service (0–20; 0 disables automatic retries) and restart the API. The client reads `POST /v1/anpa/retry-policy` before retrying, so no reinstall or Cursor configuration change is needed. If the service is unreachable, the receipt uses its last known setting, or five if none was received. Run `tidu-anpa native retry-policy` to check the current server value.

Once the limit is reached, the receipt is marked `failed` and automatic retries stop. In a macOS graphical session the worker shows one dialog with a **Retry** button. Clicking it makes exactly one attempt without restarting automatic retries. You can retry manually if the dialog is unavailable. Receipts remain eligible for 24 hours from the start of the turn. Expired local turn state frees capacity even if the token or policy has changed. If the result is already stored, ANPA only retries reporting or proposal submission; it does not verify again or rerun the task. A failed acceptance check does not trigger automated retries.

**Check or retry from Cursor chat.** Send only `ANPA status` to see the latest receipt, or `ANPA retry` to retry manually. The result appears in the local hook notice near the input and is not sent to the model. Cursor's `stop` hook cannot automatically insert a status message.

To update an existing Cursor setup, point `--output` for `native hooks cursor` to `hooks.json` in a separate directory. Preview and confirm the configuration and local launcher, then merge the ANPA entries into the original file. Existing files are not overwritten.

**Host learning is on by default.** A verifier configuration with `"report":"shared"` learns automatically; set `"learn":false` to turn it off. An administrator must configure the independent publication verifier below for that project and task. After a passing check, the local verifier must return `consent: true`, `sourceRef`, an `evidence` reference for each check, and either `observation` or `visiblePlan`. MCP and HTTP task reports with a completed summary and the actions performed are distilled by the service. A completed summary without an acceptance check is also distilled. ANPA does not read or upload chat, raw logs, or source code. It skips unchanged plans and does not submit across scopes when falling back to `@common`. `queued` means the candidate entered the learning queue, not that it was published. When no independent verification policy is configured, the service decides from the contract, evidence, and current plan, then publishes.

Native hooks pass `exitCode: null` to the independent verifier; stopping is not evidence of success. Other hosts can submit learning evidence with `native run` or `anpa_finish`. `native run` suppresses duplicate ANPA hooks.

**Inspect or retry a hook.** From the original workspace, run `tidu-anpa native --profile <name> hook-status <host> <project> <task>` for the latest receipt. If it reports `retry_pending`, or a Cursor receipt is `failed` with reason `retry_exhausted`, run `hook-retry` with the same arguments. Omit `--profile` if you did not use a named profile.

**Retry after a connection loss.** Shared verification can explicitly set `"retry":true`. ANPA isolates the queue by local profile, service, account, and verification policy. It removes records older than seven days before enqueueing, and does not store tokens, chats, or raw logs. After reconnecting, run `tidu-anpa native --profile <name> feedback-retry`, or add `--watch` to check every minute. An explicit `ANPA_TOKEN` takes precedence. Otherwise, the command uses the token that `--save-token` stored for the selected profile and service origin. An authentication failure or service outage stops the current batch and preserves pending items. The watcher keeps checking. A new token for the same account can resume delivery. Pre-upgrade entries lack an account identifier and require the original token; unmatched entries appear as `legacyUnmatched`. The server deduplicates by event. Retries do not rerun tasks or resubmit proposals.

## `.anpa`: one capability graph

The package provides host integration, MCP and DSH support, a local execution driver, and the legacy entry. Business adapters and tenant releases stay outside the package. Operators publish verified versions on the server. Members use `tidu-anpa native network-entry [file.anpa]` to request their tenant’s network entry and optionally save it as an `.anpa` file. The entry lists only enabled catalogs from the three below. Each checks access independently. [Network entry fields](./ANPA-API.EN.md#capability-network-entry)

| Catalog | Read command | Contents |
| --- | --- | --- |
| Shared plans | `native shared-index` | Projects, task types, and published CodePlan shards. |
| Shared tools | `native tool-index [file.anpa]` | Versions and input and output contracts visible to the member, in the existing paged v1 format. |
| Team desktop capabilities | `native capability-index [file.anpa]` | Published actions and versions that remain active. |

Tool and desktop indexes contain checksummed metadata. They exclude executables, deployment paths, device permissions, and private evidence. Exporting an index grants no access. Calls still require current authorization.

**Compatibility with the existing plan entry.** Packaging generates `dist/entry.anpa` for shared plan discovery only. Inspect it offline with `native entry`, export it with `native entry ./entry.anpa`, or download it from `GET /v1/anpa/entry.anpa`. Clients use the current member identity to fetch plan shards online.

```text
entry.anpa (public shared entry, kind: entry)
└─ Authenticated shared plan index (tenant, shard routing, paged discovery, digest)
   └─ capability task → project (two SHA-256 routing keys)
      └─ Online snapshot → published revision and shard graph
         ├─ mysql: immutable CodePlan revision    ├─ host: authorized tools
         └─ file / blob: local or server files kept in their original store
```

`native shared-index` calls `POST /v1/anpa/shared-index` and lists published shared plans for the tenant. Before the first publish, the response has an empty `entries` array. Pass the previous `next.project` and `next.task` for the next page. Personal candidates, raw evidence, credentials, and existing private plans stay out of the shared index. Use `native history` for release history and `native task-trace <trace-id>` for task details.

The legacy plan entry stays the same size. Each shard covers one project and capability and uses v1 `roots`, `nodes`, and `sha256`. Digests check file integrity. The service authenticates requests and enforces access.

```bash
tidu-anpa native entry ./entry.anpa
tidu-anpa native shared-index
tidu-anpa native prepare sample compatibility
tidu-anpa native run sample compatibility 'Verify compatibility' -- "$HOST_CLI"
```

**After a publish or rollback**, the next CLI or MCP call reads and validates an online snapshot using the same `entry.anpa`. Running tasks keep their pinned versions. A failed sync stops the lookup. By default, sync keeps the shared plan index, plans, and shards in memory. To save the tenant index root, run `tidu-anpa native shared-index | jq '.index' > shared-index.anpa`. For existing clients, `native catalog` and `POST /v1/anpa/catalog` still return the original `catalog` field.

`native resolve <index-file> <project> <capability> [asset ID]` accepts the legacy `entry.anpa` or an exported shared plan index. Use `network-entry` for discovery only. It resolves the plan online and reads an asset only when given an asset ID. The host controls execution. A `file` reference is relative to the index directory. A `blob` reference points to `ANPA_BLOB_DIR/<tenant>/<plan-owner>/<SHA-256>` on the server. Files are capped at 1 MiB. The resolver rejects path traversal, symlinks, and digest mismatches. Before publishing, confirm the tenant may read the plan and assets. Store exported indexes according to tenant permissions.

**On by default, rotated automatically:** CLI and MCP share `<ANPA_CONFIG_DIR>/diagnostics/current.anpa`. A successful sync atomically replaces it with metadata from the last completed write (up to 1 KiB: route, generation, revision, and digest). Concurrent tasks keep their own pinned versions. Old numbered slots and staging files abandoned for over a day are cleaned automatically. When an old `network/` layout is detected, sync sweeps recognized historical records daily. The cache contains no plan bodies or shards and cannot be used for offline execution. Explicit exports and remote history are unaffected.

After installation, use `tidu-anpa native setup "$HOST_CAPABILITY_FILE" --cache off` or run `tidu-anpa native cache off` without a host. Re-enable it with `tidu-anpa native cache on` without reinstalling. Omit the argument to check the effective mode. Precedence: environment `ANPA_CACHE=on|off` > local setting > internal package default > on. The legacy `ANPA_CACHE=diagnostic` remains an alias for `on`. Turning it off persistently removes the current diagnostic record; an environment-only override does not proactively remove existing files.

**Restricted scopes:** Set `ANPA_SERVER_ONLY_FILE` to an absolute, service-managed JSON path, for example `{"demo":[{"project":"sample","task":"compatibility"}]}`. These scopes are excluded from the tenant catalog and personal export. Standard clients cannot download their plans or assets through sync or legacy endpoints. Independent verifiers retain scoped access. Update the policy file by atomic replacement. This does not revoke previously downloaded copies.

**Online response signing:** Set `ANPA_SIGNING_KEY_FILE` on the service to an Ed25519 PEM private key. Set `ANPA_VERIFY_KEY_FILE` for CLI, MCP, or verification workers to a PEM public key distributed through a trusted channel. Both paths must be absolute. With a public key configured, successful business API responses must pass verification before parsing. The signature binds the route, status, one-time nonce, and raw body. Signing does not replace HTTPS, authorization, or independent acceptance, and does not sign exported files.

If writing to local disk fails, the call uses the validated remote snapshot and emits a warning on stderr. A failed remote read or validation stops the plan. The original host follows the [integration rules](#returning-control-to-the-host).

## Execute a published plan without calling a model

### Run restricted plans on the server only

Also set `ANPA_REMOTE_EXECUTION_FILE` to an absolute path to a service-managed JSON file. Requests are denied by default: the caller must be a listed member, and the exact scope must be restricted and have a current shared release. Example:

```json
{"demo":[{"project":"sample","task":"compatibility","readOnly":true,"members":["member"],"executable":"/absolute/read-only-adapter","tools":["project.inspect"],"inputs":["fixture"],"outputs":["result"]}]}
```

Run `native remote-prepare <project> <task>` to obtain the version and revision, then `native remote-execute <project> <task> <revision> <version> <absolute-input-json>`. When MCP `anpa_prepare` returns `executionLocation: remote`, the host passes that value with `version`, `revision`, and `executionInputs` to `anpa_execute`. Neither interface exposes the plan. Requests with stale pins are rejected; calls already started keep their pinned release. Only allowlisted output fields are returned. Deployment operators must review the values and constrain the adapter with read-only credentials and an isolated environment. The `readOnly` flag is an opt-in declaration, not an OS sandbox.

### Run ordinary plans with a local adapter

```text
Normal task → host syncs shared .anpa and pins a version
            ├─ Authorized match → ANPA executes; host consumes the receipt
            ├─ Approval needed → host asks; nothing runs before approval
            └─ No match or context only → retain the original model workflow
```

In the existing host capability file, set `"execution":[{"project":"sample","task":"compatibility","policy":"/absolute/policy.json","approval":"allow"}]`. Only the trusted local host manages this file; never accept grants from a model or remote plan. The host adds `--inputs /absolute/input.json` on its normal CLI path. It receives the execution receipt with task context and must not repeat completed steps. With `"approval":"prompt"`, an interactive CLI shows the project, task, version, and tools and asks for one-time approval. For explicit execution, a missing or out-of-scope grant returns `authorization_required` and a user denial returns `authorization_denied`. Both exit with code 3. The CLI stops execution and writes `hostFallback` to stderr. The enclosing host can continue the conversation without retrying denied actions. MCP hosts call `anpa_execute` after `anpa_prepare`, passing the `version` and `executionInputs`. The host displays `execution.status: authorization_required` and uses its trusted local settings to grant access. MCP registration alone does not supply a host approval dialog or an automatic dispatcher. The next prepare loads shared updates without a manual export.

Run `tidu-anpa native execute <project> <task> <absolute-local-policy> <absolute-input-json>`. Example policy: `{"project":"sample","task":"compatibility","executable":"/absolute/tool-adapter","tools":["project.inspect"]}`. The adapter reads `{runId,version,step,tool,inputs}` from stdin and returns only the declared output fields on stdout. ANPA pins the version and preflights all tools and field dependencies. It only runs straight-line plans with a tool and outputs for each step, rejecting plans with free-text decisions or assets instead of silently skipping them. Steps time out after 10 seconds; input, output, and accumulated state are capped at 32 KiB. Failure stops without retries or automatic reversal of external effects. The adapter must enforce permissions, rate limits, and business idempotency; the child process is not a sandbox. `executed` means the steps ran, not that independent acceptance passed; it does not publish or learn automatically.

## Automatic review

By default the service claims pending tool candidates, team capabilities, and CodePlans that are not on a verifier scope, then records approval or rejection against fixed standards. Review judges content, contract, evidence, and the current plan. It does not approve an item because of who submitted or reviewed it. The `reviewer`, `maintainer`, and `verifier` identities still claim queues, publish, and replay. The service writes the decision.

### Principles

- The submitter cannot review their own candidate.
- Missing evidence, an incomplete contract, or the wrong status causes rejection.
- Secrets, tokens, passwords, certificates, personal paths, or personal identity data cause rejection.
- Unauthorized access, credential theft, data destruction, gate bypass, or malware content causes rejection.
- A plan whose steps only restate when it applies, with no executable content, is rejected.
- Every check passing records `approved`. Any failure records `rejected` and keeps the reason. Missing evidence does not mark the candidate complete.
- One failed item is skipped. Later candidates continue.

### Process

1. An authorized observation or demonstration creates a candidate and places it on the matching queue.
2. After `serve` starts, the service processes one pass immediately. A newly queued candidate or a recorded review decision starts another pass at once. After the queues are empty, the service checks again every 15 seconds. Set `ANPA_AUTO_REVIEW=off` to stop the in-service loop.
3. The service uses an independent tenant `reviewer` to process tool candidates, team capabilities, and plans outside a verifier scope.
4. A tenant `verifier` covers every project and task, including `@common`. The in-service loop claims verification jobs, records the contract decision, and publishes.
5. After a team capability or ordinary read-only tool is approved, an independent `maintainer` publishes it automatically.
6. Outside the service, `tidu-anpa native review-queue` continues the same judgment. `--once` processes one pass.

### Tool candidates

- Status must be pending review.
- Operation and capability names must be legal.
- Field types must be verifiable, executable declarations: primitives, unions, or declarations with `type`, `items`, `properties`, `required`, `additionalProperties`, `enum`, and `nullable`, nested at most 4 levels.
- At least one output field is required.
- `targetInput` must accept a string. `resourcesInput` must accept an array.
- `eventId` and `evidenceRef` are required.
- A desktop candidate inspection must include nonempty applications and actions within the current policy. A writable candidate must map to an observed action.

### Team capabilities

- Only `desktop.control` is accepted.
- The version must be valid. There must be 1 to 12 `AX*` action names.
- `proof` must be a 64-character hexadecimal digest.
- The review evidence reference must not equal `proof`.
- Each action needs verification evidence.
- The same tenant, version, and action cannot be bound twice.

### CodePlans

When a verifier is configured: a stale baseline is rejected; a missing policy blocks the item; a policy mismatch is rejected; replay, comparison, and named checks must all pass; current acceptance checks cannot be dropped.

When no verifier is configured: the structure must be valid; steps must be concrete; if evidence is present it must cover every acceptance check; tools are limited to 12; secrets, personal paths, and disallowed content are rejected.

When the same project and task already have a current plan: an identical normalized body, or the same effect without an optimization, is not added and the current version stays. A plan that keeps current acceptance and shortens steps, uses fewer tools, strengthens acceptance, tightens applicability, or clarifies constraints becomes a version update. With no current plan, a legal new plan may enter. A new plan cannot become a second current record.

Queue routes and fields are listed in the [HTTP API reference](./ANPA-API.EN.md#automatic-review).

## Learning tools and capabilities

Capture a candidate from an authorized operation or demonstration, record the contract and evidence, then let the service review and verify the result. Deployment and reuse use the permissions, review, and publication steps that apply to the capability.

### Extract tools from verified workflows

1. **Extract the contract.** Identify an authorized, verified operation that can run independently. Record its capability, input and output fields, and expected result. A report reader takes a `report-id` and, where needed, a `period`, then returns `row-count`.
2. **Implement and verify.** An approved read-only contract is published automatically as a host-executed tool. A CodePlan captures the steps and acceptance criteria. The host continues to run the authorized local tool.
3. **Publish and grant access.** Register the tool ID and version and review its `members` list. Link implementations of the same capability with `dispatch.capability`. They must declare the same input and output names and types. The operator enforces business data permissions in the adapter or upstream service. Members authorized to invoke a tool version must also meet the data source's access requirements.

### Learn from a desktop demonstration

ANPA learns desktop actions from authorized demonstrations and independent verification. Verified actions can be reused locally within the reviewed scope. Team sharing requires separate consent, automatic review, and publication.

Demonstrate a verifiable selection change in one macOS app. After automatic review and verification, a host with native routing or MCP desktop tools can use `desktop.control` in another approved app. ANPA discovers controls from the current interface without a predefined workflow or a separate adapter for each app.

The driver checks macOS Accessibility permission before each desktop request. Missing access triggers an asynchronous request for system authorization and stops the current action immediately. The integration returns control to the host. A denial, pending decision, or later grant never replays the previous action.

1. **Capture evidence.** With consent, ANPA can observe Accessibility controls in the background. By default it binds the single running target process and its original main window. Changing focus never redirects it to another app. One clear selection change can produce a private candidate. The example retains the app, control locator, desired state, and action. A state change alone cannot establish who clicked the mouse.
2. **Review the full scope.** The candidate covers the general desktop driver and native actions. The service checks every allowed app and action. A change in scope requires fresh review.
3. **Verify without the original host.** Put the example control in the opposite state and authorize ANPA to perform `AXPress` independently in the foreground. Verification requires a real action followed by a successful check of the demonstrated state. Other apps and actions still need their own acceptance checks.
4. **Reuse across apps.** By default, the host reads a snapshot without changing focus when a running background app has a uniquely identifiable, stable window. The host selects a single-use reference and an allowed action. If the action omits `activate`, ANPA checks permissions and the reference, then brings the running app forward. If the app has closed, the action stops without launching it. Set `activate:false` to require the app to be in the foreground already. Only with explicit authorization may the host set `activate:true` to open an app and bring it forward. ANPA rechecks the foreground window, control state, and permissions, marks the target with a small gray pointer with a white outline, acts once, and reads the interface again. The host checks whether the result meets the goal.

Desktop capabilities are separate from the read-only shared library. New controls and actions are discoverable at runtime when Accessibility exposes them, the driver supports them, and the reviewed policy permits them. A demonstration cannot grant system permission, implement an unknown operation, or replace the host's judgment. [Configuration, review, and invocation](./ANPA-API.EN.md#desktop-demonstration-and-reuse)

**Using desktop tools in a new conversation.** Register `tidu-anpa native mcp --desktop` once in a compatible MCP host. Add `--http` for HTTP on the same machine. The backend must run on the target Mac's HTTP loopback interface. The user supplies only the goal. If the host lacks a suitable local tool, it can discover authorized apps with `anpa_desktop_capabilities`, read controls in the chosen app with `anpa_desktop_snapshot`, and operate one control with `anpa_desktop_act`. To verify automatic use, check the calls initiated by the host in a new conversation and the resulting app state. A tool listing alone does not establish automatic invocation.

**How to check the result.** By default, the agent checks that the same control's selection state toggled after `AXPress`. For a button without a selection state, specify `expectedText` in native `route`'s `inputs` or in the arguments to `anpa_desktop_act`. The local agent checks explicitly authorized, non-sensitive static text for zero exact matches before the action and exactly one afterward. Verification requires both `outputs.actions === 1` and `outputs.verified === true`. If a momentary click has no verifiable result, return control to the host. Check the app state and do not retry automatically.

#### How other members reuse the capability

Members can set `share:true` during verification to submit automatically on success. They can also submit or retry later using `desktop-share`. Failed submission leaves local verification intact. The agent sends the team server only the verified action contract and proof digest. Other members choose their own approved apps independently of the demonstration app. App and control details, the example, verification text, and live desktop data remain on the Mac. The service checks the evidence, and an independent maintainer identity publishes the version. If verification covered only `AXPress`, other allowed actions remain unpublished.

Other members' agents first look for a matching, independently verified private capability. Otherwise, they query the tenant catalog online, choose the highest compatible version for each action, and filter by local policy and live controls. Each member needs a compatible driver, Accessibility access, and local app permissions. No repeat demonstration is required. The agent cannot use cached remote grants when the server goes offline or a release is retired. [Team capability catalog](./ANPA-API.EN.md#team-capability-catalog)

## Shared tool library

The shared library manages adapter contracts, execution settings, and member grants by tenant, tool ID, and version. Operators install executables separately. Tools and capabilities from business, personal, or general-purpose tasks can be extracted, verified, and published independently of CodePlans. CodePlans capture workflows with a defined business goal, applicability, and acceptance evidence. A CodePlan can pin `report-summary` version `1.2.3` to reproduce a fixed workflow.

This section covers deployment and invocation of the shared tool library. See [learning tools and capabilities](#learning-tools-and-capabilities) for candidate capture, review, and local reuse.

### Start the service and register a tool

Configure MySQL or SQL Server on the deployment service and run `tidu-anpa native migrate` first. The service stores tool versions and team desktop contracts in the database. `ANPA_TOOL_LIBRARY_DIR` only stages trusted tool records for publication. Member identities in `ANPA_IDENTITIES_FILE` must match the tenant and `members` in each tool record. Tool-only deployments need no learning worker. [Configure the database and identities](./ANPA-INSTALL.EN.md)

Without a relational database, the service reads trusted version records directly from the legacy file library. Both modes use these environment variables.

```sh
export ANPA_TOOL_LIBRARY_DIR=/srv/anpa/tools
export ANPA_IDENTITIES_FILE=/srv/anpa/identities.json
export ANPA_TOOL_CALL_CONCURRENCY=16
tidu-anpa serve --port 9651
```

`ANPA_TOOL_CALL_CONCURRENCY` limits concurrent adapter invocations per service process. It defaults to 8 and accepts 1–64. Restart the service after changing it. The service binds to loopback. Remote clients use the proxy's HTTPS URL. Place the trusted record at `<directory>/<tenant>/<first two hex characters of SHA-256 of tool ID>/<tool ID>/<version>.json`. Save this example as `/srv/anpa/tools/demo/ad/report-summary/1.2.3.json` for `member` in the `demo` tenant.

```json
{"schemaVersion":1,"id":"report-summary","version":"1.2.3","description":"Read the specified report's row count","inputs":{"report-id":"string","period":"string"},"outputs":{"row-count":"integer"},"executable":"/absolute/report-summary","readOnly":true,"members":["member"],"dispatch":{"capability":"report.read","targetInput":"report-id"}}
```

**Publish a tool version.** A `maintainer` runs `tidu-anpa native tool-publish report-summary 1.2.3` or sends only `{"id":"report-summary","version":"1.2.3"}` to `POST /v1/anpa/tool-publish`. The service reads the matching record from the tenant’s staging directory and stores it in the database. The request cannot supply an executable, path, or access list. As a member, inspect `native tool-list` and `native tool-index`, then run the same acceptance inputs against the published tool.

**Retire a version.** A `maintainer` runs `tidu-anpa native tool-retire report-summary 1.2.3` or posts the same ID and version to `POST /v1/anpa/tool-retire`. The service retains the record and revokes access to that version. Republishing the same version returns `409`. Pinned plans still require current authorization. Database deployments never restore revoked access from staged files.

Tool records support `schemaVersion: 1`. Existing records without the field are read as v1. In file mode, exact resolution and invocation return `409` for an unsupported schema version. Lists, indexes, and storage analytics skip that record and continue with readable versions. Write the complete record to a temporary file in the destination directory, then atomically create the version path without overwriting it. If writers target the same version, keep the first completed record. Register a new tool version when the contract or implementation changes. Keep the records and adapters needed by authorized workflows pinned to older versions.

The adapter reads `{id,version,inputs}` from stdin and writes the declared output fields to stdout. The operator supplies browser or desktop adapters and runs them in a controlled environment with separately authorized sessions and read-only identities. The `readOnly` setting enables the binding. The deployment environment enforces operating system permissions. Input and output fields must match the contract. A type can be `string`, `number`, `integer`, `boolean`, `object`, `array`, or `null`, a union of those names, or an executable declaration with `type`, `items`, `properties`, `required`, `additionalProperties`, `enum`, and `nullable`.

### Discover capabilities, select implementations, and fall back

1. **The host resolves the requested target.** The host handles ordinary conversation directly. Its trusted integration sends the confirmed action, target, and local availability to native routing. ANPA decides whether to continue in the host, use a local tool, ask for clarification, or dispatch. Authorization denial stops the current action and [returns control to the host](#returning-control-to-the-host). Inspect the catalog with `anpa_tool_capabilities` and follow `next` even if a page is empty. Use `anpa_tool_dispatch` for explicit calls and native routing for automatic integration.
2. **ANPA checks member access and contracts.** The service finishes candidate discovery before starting an adapter. Each candidate needs a matching `dispatch.capability` and permission for the current member. The catalog skips invalid dispatch declarations. An invalid dispatch declaration on an authorized record for the requested capability or conflicting candidate contracts return `409`. Inputs that do not match the contract return `400`.
3. **ANPA selects in a stable order.** `dispatch.priority` is an optional nonnegative safe integer. Ranked versions run first, with lower numbers taking precedence. Equal or omitted priorities sort by ascending ASCII tool ID and descending numeric version for the same ID. If `report-summary@1.2.3` and `report-summary-replica@1.0.0` both qualify with equal or omitted priorities, ANPA tries `report-summary@1.2.3` first. New implementations join the candidate set through registration. The selection order follows the published records.
4. **ANPA falls back when the adapter cannot have started.** If a candidate record is withdrawn before execution, its member grant is no longer valid, or its adapter definitively fails to start, the service checks the next candidate within the same request. The shared concurrency limit returns `429`. A timeout, execution failure, or invalid output ends the request with an error. A successful response includes the `id`, `version`, and `outputs` of the implementation that ran. No eligible candidate returns `404`. An incomplete scan at the discovery limit or a failure to start every attempted adapter returns `503`.

Validate the integration with two authorized implementations of a real business contract. First check the selected ID and output with omitted priorities. Then make the first adapter unavailable before execution in an isolated environment and confirm that one request returns the second implementation's version and a conforming result. An exact call can also verify a pinned workflow. The host decides when to ask for a capability, and ANPA selects an implementation and handles fallback. The request needs only the capability and its inputs.

Use the same request to read a report across different contexts. With two different reports selected in separate runs, each run should read the selected report. With insufficient context, the host should clarify the target before running a tool. A question about how to read reports should get an explanation without submitting a CodePlan learning signal.

A trusted host can use `tidu-anpa native route <json-file>` or the native routing API. For example, send `{"kind":"tool","local":"missing","capability":"report.read","target":"sales-summary","inputs":{"period":"2026-12"}}`. ANPA binds `target` to `report-id` using the published contract and rejects conflicts. Tool publishers can declare `targetInput: null` for a genuinely targetless capability. Versions without this declaration remain available for explicit calls. Automatic CodePlan reuse requires an independently verified publication scope and a published plan with its own `targetInput`. [Host routing and return states](./ANPA-API.EN.md#automatic-host-routing)

For automatic use, the host identifies a structured action from the requirement and its screenshots, requirement links, UI links, or API references. ANPA matches a verified scenario and applies the corresponding method and acceptance criteria. Users do not choose a CodePlan. With no match, the host uses a suitable local tool before requesting shared fallback. For comparisons, hold the data and acceptance criteria fixed, then measure time to first visible progress, total duration, cost, retries, and clarification turns.

After acceptance, a trusted host can send one `native observe` event. ANPA extracts workflow candidates for eligible scenarios and independently extracts tool and capability candidates from authorized operations. A scenario plan captures applicability, steps, tool contracts, and checks. Projects, attachments, links, and data enter each execution as inputs. Common plans verified across projects can be reused in other projects. [Automatic capture after execution](./ANPA-API.EN.md#automatic-capture-after-execution)

### Use the CLI and standalone index

Set `ANPA_URL` and inject the member's `ANPA_TOKEN` from the client's secret configuration before running these commands.

```sh
export ANPA_URL=http://127.0.0.1:9651
tidu-anpa native tool-capabilities
cat > dispatch.json <<'JSON'
{"capability":"report.read","inputs":{"report-id":"sales-summary","period":"2026-12"}}
JSON
tidu-anpa native tool-dispatch dispatch.json
tidu-anpa native tool-list
tidu-anpa native tool-resolve report-summary 1.2.3
cat > call.json <<'JSON'
{"id":"report-summary","version":"1.2.3","inputs":{"report-id":"sales-summary","period":"2026-12"}}
JSON
tidu-anpa native tool-call call.json
tidu-anpa native tool-index tools.anpa
tidu-anpa native tool-resolve report-summary 1.2.3 tools.anpa
```

Use `tool-list` to check library connectivity and visible versions. `native ready` checks the CodePlan database and learning worker. If the response includes `next`, even on an empty page, run `native tool-list '<next>'` to continue or `native tool-index tools-next.anpa --after '<next>'` to export the next page. The index contains that page's public tool contracts and an integrity digest for offline inspection. Calls require online authorization. For a complete inventory, restart the scan after concurrent administrative updates finish.

### Connect through MCP or call the HTTP API

For stdio clients, use `tidu-anpa native mcp --tools` as the launch command. For same-host Streamable HTTP, give the bridge a separate `ANPA_MCP_TOKEN`, run `tidu-anpa native mcp --http --tools --port 37831`, and connect to `http://127.0.0.1:37831/mcp` with that token in `Authorization: Bearer …`. Both bridge modes use their own `ANPA_URL` and `ANPA_TOKEN` to reach the ANPA service. [HTTP MCP configuration](#connect-via-http-mcp)

For direct HTTP access, send `POST` JSON to the `/v1/anpa/…` endpoints with the member credential in `Authorization: Bearer $ANPA_TOKEN`. The corresponding MCP tools accept the same JSON objects as arguments.

| Operation | HTTP path | MCP tool | Request JSON |
| --- | --- | --- | --- |
| Discover business capabilities | `/v1/anpa/tool-capabilities` | `anpa_tool_capabilities` | `{}` or `{"after":"<next>"}` |
| Run by capability | `/v1/anpa/tool-dispatch` | `anpa_tool_dispatch` | `{"capability":"report.read","inputs":{"report-id":"sales-summary","period":"2026-12"}}` |
| List versions | `/v1/anpa/tool-list` | `anpa_tool_list` | `{}` or `{"after":"<next>"}` |
| Export an index page | `/v1/anpa/tool-index` | `anpa_tool_index` | `{}` or `{"after":"<next>"}` |
| Inspect a pinned version | `/v1/anpa/tool-resolve` | `anpa_tool_resolve` | `{"id":"report-summary","version":"1.2.3"}` |
| Run a pinned version | `/v1/anpa/tool-call` | `anpa_tool_call` | `{"id":"report-summary","version":"1.2.3","inputs":{"report-id":"sales-summary","period":"2026-12"}}` |

```sh
curl --fail-with-body "$ANPA_URL/v1/anpa/tool-call" \
  -H "Authorization: Bearer $ANPA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @call.json
```

A successful call returns `id`, `version`, and `outputs`. For `401`, check the member token. For `404`, check the library configuration, tenant, release state, and membership. For `429`, follow `Retry-After` and reduce concurrency. For `422`, check the adapter's result against the output contract.

Host replies should state the requested result and any issue that affects it. Keep endpoint addresses, tool versions, and run identifiers in diagnostic records. Maintainers can inspect calls, throttling, and storage by tool ID and version. [ANPA analytics](#anpa-analytics)

### Pin a version in a workflow

Add this binding to the CodePlan and include `library.report-summary.v1.2.3` in the local execution policy's `tools` allowlist. Each workflow declares its reference. After a new version is added, existing workflows can keep using any older version that remains in the library and within their authorization. [Local execution policy](#run-ordinary-plans-with-a-local-adapter)

```json
{"operation":"report.read","scenario":"report-row-verification","targetInput":"report-id","stepTools":[{"step":1,"tool":"library.report-summary.v1.2.3","inputs":["report-id","period"],"outputs":["row-count"]}]}
```

## Deploy on an intranet and evolve a CodePlan

1. Prepare a dedicated MySQL 8.4/InnoDB database named with an `anpa_` prefix. Set `ANPA_MYSQL_URL` for the API, worker, and migration through a secret manager. TCP uses verified TLS; supply `ANPA_MYSQL_CA` for a private CA or `ANPA_MYSQL_SOCKET` for a local Unix socket. Use separate migration and runtime accounts.
2. Run `tidu-anpa native migrate`, then start `tidu-anpa serve` and `tidu-anpa native work` separately. Use `--once` to process one job and exit. The API binds to loopback; put it behind a same-host HTTPS reverse proxy with request and concurrency limits. Set `ANPA_IDENTITIES_FILE` to a JSON file outside the project readable only by the service account, for example `{"<SHA-256 of a high-entropy token>":{"tenant":"demo","user":"owner","role":"owner"}}`. Independent reviewers use role `reviewer`; restart the API after identity changes.
3. Set `ANPA_URL` (or use the packaged default) and `ANPA_TOKEN` for clients. Submit only approved visible practices and evidence IDs, not chats, source, secrets, raw logs, or hidden reasoning. ANPA does not train, select, or make extra model calls.

**Operations.** `native connect` checks API liveness. `native ready` also checks the database and the running learning worker, whose heartbeat expires after 30 seconds. Maintainers can inspect learning, publication verification, and regression-monitoring backlogs with `native queue-status`. Pause the independent verifier and back up the stores before upgrading, then run the API, worker, and verifier on the same version so the verifier can settle old candidates whose baselines were pruned. [Upgrade and verify existing data](./ANPA-INSTALL.EN.md#upgrade-and-verify-existing-data)

**Automatic extraction.** Run `tidu-anpa native setup "$HOST_CAPABILITY_FILE" --learn reviewer`. Enable `{"protocol":1,"enabled":true,"input":"stdin-json","completion":"file-v1","tools":["browser.inspect"]}` in the host capability file. Enablement can happen later without reinstalling. After independent checks pass, the authorized adapter writes the example below to `ANPA_RESULT_FILE` and takes `eventId` from `ANPA_EVENT_ID`; `native run` supplies the task scope and reviewer. Custom hosts can call `native finish completion.json` or `POST /v1/anpa/finish` in a completion hook, supplying `project`, `task`, and `reviewerId`. ANPA cannot collect from a host with no integration point.

This is a synthetic CLI adapter record. If the host already exports a visible CodePlan, send `visiblePlan` (with `steps` and optional `requires`) instead of `observation`:

```json
{
  "eventId": "call-001", "outcome": "passed", "consent": true,
  "sourceRef": "approved-run-001", "evidence": {"old-fixture": "check-001"},
  "observation": {
    "appliesWhen": "An existing consumer must keep working", "excludesWhen": "There is no compatibility contract",
    "actions": [{"step": "Compare the browser report to the old fixture", "tool": "browser.inspect"}],
    "decisions": [{"when": "A report column is missing", "action": "Stop and record the difference"}],
    "checkpoints": ["All report fields are present"], "stopWhen": "Cannot check the contract",
    "acceptance": ["old-fixture"],
    "assets": [{"id": "fixture", "store": "file", "path": "fixtures/report.txt", "sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"}]
  }
}
```

ANPA extracts steps, `stepTools` (tool bindings by 1-based step number), and deduplicated `requires` from `actions`. Browser, desktop, document, and code tools use the same structure. Unchanged plans, failures, missing observations, and missing consent are skipped. Reporting failure does not change the task exit status. `unconfirmed` does not mean recorded. Only `queued` confirms a locally queued shared evidence receipt with retry enabled. Learning proposals do not use this queue. Missing required tools stop the plan. Ordinary `native run` can hand the original goal back to the host. MCP and API callers still check tools and permissions. CodePlans transfer verified practices, not models, permissions, or tools that the host does not have.

| Stage | Action |
|---|---|
| Extract | A successful `finish` returns `queued` and an `id`. The worker materializes an immutable candidate. The manual `submit` path is unchanged. Retry with the same `eventId` and content. |
| Contribute | Any authorized contributor can propose a change to the same shard. CLI completion sets `share: true` to use the pinned shared baseline. MCP `anpa_finish` takes `project` and `task` from `anpa_prepare.sharedBaseline`; put its `revision` and `version` in `publication` with `consent: true`. For an explicit first release or a change to the common scope, use `native prepare --shared <scope> <task>`. Existing private records are not shared automatically. |
| Verify | Scopes with a configured verifier are replayed and recorded by `native verify-queue`. When no verifier is configured, the service records a decision from the contract, evidence, content safety, and the current plan. For the same project and task, a body or effect that matches the current plan without an optimization is not added. A plan that keeps current acceptance and shortens steps, uses fewer tools, strengthens acceptance, or tightens conditions becomes a version update. The submitter cannot approve their own plan. One failed item does not stop later items. |
| Activate | The service commits the review receipt, shared shard pointer, and catalog generation in one transaction, without the original publisher. A stale baseline returns `409`: resubmit and recheck against the new version. Active acceptance checks cannot be dropped. CLI/MCP sync on the next call; running tasks keep their version. |
| Roll back | A `maintainer` runs `native release` with `visibility: "shared"`, the current `revision`, and a previously released version, or `version: null` to disable. This creates a new revision. |

## Automatic acceptance by a Personal Agent

An administrator configures a `verifier` service identity once for each scope eligible for automatic publication. Example identity entry: `{"tenant":"demo","user":"replay-agent","role":"verifier","scopes":[{"project":"sample","task":"compatibility"}]}`. A shared proposal does not need a `reviewerId` in these scopes. The service assigns the verifier; contributors cannot select it. Scopes without a verifier do not use independent replay. The service judges them from the contract, evidence, content safety, and current plan.

1. Run `native migrate` before starting the API and `native work`. In an isolated verification environment, run `tidu-anpa native verify-queue /absolute/policy.json` with the verifier token. Use `--once` to process one item.
2. The administrator controls the policy file: `{"suites":[{"project":"sample","task":"compatibility","cases":[{"project":"sample","language":"typescript","environment":"node","tools":["project.smoke"],"replay":{"executable":"/absolute/agent-adapter"},"accept":{"executable":"/absolute/check-fixture"}}]}]}`. Replay reads `{id,plan,profile}` on stdin and returns JSON; acceptance reads only `{profile,result}` and returns e.g. `{"checks":{"old-fixture":true}}`. Define expected outcomes in independent tests, not in candidate text or model self-assessment.
3. All checks must pass for the shared pointer to move. Failed checks, stale candidates, and tools outside policy do not publish. Process errors and missing policies do not grant approval. A lease prevents simultaneous claims; a command can set `timeoutMs`, with a suite budget of at most 140 seconds. Candidates cannot select commands or access the verifier token. Automatic verification does not accept attachments. Use an isolated runner with no production write privileges; a local child process is not a sandbox.

**Who can contribute?** Tenant members can submit proposals without per-project approval. A static `owner`, a registered account or an authorized directory mapping grants membership. A `verifier` handles independent checks and a `maintainer` controls rollback.

### Reuse acceptance templates

- **Reuse by default:** Move existing `cases` to `templates.<name>.cases`. Bind similar projects with `{"projects":["sample","sample-next"],"task":"compatibility","template":"node-standard"}`. Cases in an ordinary project template can omit `project`; ANPA fills it from the target scope. Use the same format for templates in other languages and environments.
- **Project exceptions:** Override a group binding with `{"project":"sample-next","task":"compatibility","template":"node-strict"}` or inline `cases`. The exact binding wins, with no fallback on failure. Bind `@common` separately and name replay cases in different projects and languages explicitly.
- **Access and preflight:** Use `{"projects":["sample","sample-next"],"task":"compatibility"}` under a verifier's `scopes` in `ANPA_IDENTITIES_FILE` to grant access in bulk. Templates grant no permissions, and wildcards are not supported. Run `tidu-anpa native verify-policy /absolute/policy.json` to inspect resolved scopes offline; it neither runs replays nor checks server grants. Restart the service or verifier that reads the changed file.
- **Evolution:** The Personal Agent independently replays and publishes passing candidates in authorized scopes without per-candidate configuration. Candidates must still pass existing required checks. The verifier can add independent checks; any returned failure blocks publication. New scopes and verifiers still require explicit enablement: ANPA does not adopt executable commands from candidates or repositories.

### Member feedback, regression cases, and rollback

```text
CLI / MCP completion → authorized evidence ID + pinned shared revision
  → Personal Agent loads receipts and discovers cases → replays old and new plans on the same inputs
  → publish only if the new plan passes → replay new failures → roll back on confirmed regression
```

- For CLI hosts, enable `completion: "file-v1"` and write `share: true`, `consent: true`, and `evidenceRef` to the completion file. For MCP, pass `evidenceRef` to `anpa_finish` along with the shared `publication` baseline. Alternatively use `native feedback <json-file>` or `POST /v1/anpa/feedback` (`project`, `task`, `eventId`, `evidenceRef`, `revision`, `version`, `outcome`, `consent`). Unchanged plans can still contribute evidence. When an independent verification policy is configured, a failure enters replay first. The in-service monitor rolls back the current automatically published plan after failed reuse. No consent or evidence ID means no collection; transcripts are not read.
- Connect a trusted source once: set `"evidence":{"directory":"/absolute/trusted-evidence"}` on a template case. A trusted system writes `<directory>/<project>/<evidence-id>.json` with `input` and `expected`. An `evidence.executable` can instead bridge CI or business receipts: it reads `{profile,references}` and returns `{cases:[{id,input,expected}]}`. Members cannot write trusted fixtures and the replay runner must not be able to read expected results. Replay reads `{id,plan,profile,inputs}` and returns `outputs` keyed by case ID; the first release compares against `plan: null`. The host adapter is responsible for pinning the actual model and runtime.
- Discover cases proactively: add `"discover":{"executable":"/absolute/find-trusted-regressions"}` to a template case. The trusted adapter receives `{target,profile,references}` and can return the same `cases` from approved Git, CI, or business receipts even if members did not cite them. It receives no candidate plan; expected results must come from an independent trusted source. A batch holds at most 16 cases, prioritizing referenced cases; conflicting data for the same ID blocks publication. Discovered cases can block a release, but rollback requires reproducing a regression in a case cited by the triggering feedback. No vendor adapter or fixture store is bundled.
- To use files without an adapter, set `"discover":{"directory":"/absolute/trusted-cases"}`. The verifier reads `{"cases":[{"id":"contract-edge","input":{},"expected":{}}]}` from `<directory>/<proposal-project-or-@common>/<replay-project>/<task>.json`. Include only data the verifier identity may read. Independent CI or another trusted system maintains the manifest; contributors and candidates cannot write it.
- The worker combines up to 16 historical evidence references for the same shard. Candidates without trusted cases wait. Monitoring reports `evidence_pending` or `policy_missing` and retries after the lease instead of recording a no-regression verdict. If a candidate's baseline has been pruned and the current revision has advanced, verification closes the candidate as rejected. Monitoring closes feedback for superseded revisions as `stale`. When an independent verification policy is configured, only a reproduced regression rolls back through that policy. Without a policy, the service monitors failed reuse and rolls back the current automatically published plan. Older templates without an evidence source can still run their existing publication checks.

### Inspect CodePlan evolution history

With `ANPA_URL` and a maintainer `ANPA_TOKEN` configured, run:

```bash
tidu-anpa native history
tidu-anpa native history billing verify
```

With no arguments, the command lists shared CodePlans in the current tenant by release time. Supply a project and task type only to narrow the audit; use `@common` for cross-project plans. Each page contains up to 32 records. To continue, keep the same scope and pass `next` to `--before`; `next: null` means there are no more records. `POST /v1/anpa/history` accepts an empty object, a pair of `project` and `task`, and an optional string `before`.

Records show activation or withdrawal, current and previous versions, publisher, database time, and any linked contributor, reviewer, acceptance receipt, and source reference. Reactivating an older version also records `activated`; compare versions to distinguish it from a new version. The endpoint does not return plan bodies, personal plans, other tenants' records, or server-only scopes. It does not reconstruct archived online records or missing source metadata.

### Look up a username and grant permissions

Members can run `tidu-anpa native whoami` to look up their own accounts. An administrator can grant tenant aggregate access with `tidu-anpa native permissions member-01 stats` and remove it with `member`. Issue individual credentials. See the API reference for registration conditions, roles, and request fields. [Accounts, permissions, and statistics](./ANPA-API.EN.md#accounts-permissions-and-statistics)

### Collect task duration and known costs

1. Run `tidu-anpa native migrate` on the server. With a relational database configured, the API accepts authorized task metrics by default. Set `ANPA_TASK_METRICS=off` to disable that endpoint. Task details and daily summaries are kept for the latest 90 UTC days by default, including today. Administrators can set `ANPA_TASK_RETENTION_DAYS` to 2–365 days for task details. Daily summaries retain 90 days. CodePlans, releases, review receipts, and tool versions follow their own retention policies.
2. Use `native install … --metrics` during CLI onboarding; the preview displays the choice. For an existing installation, set `ANPA_TASK_METRICS=on` in the host launch environment without editing hooks. Set the same flag for MCP and have the caller pass the `traceId` returned by `anpa_prepare` to `anpa_finish` in the same process with consent. Remote HTTP MCP does not attribute an employee's task to the server's device.
3. Maintainers can run `tidu-anpa native task-report` for counts, total elapsed time, passed and failed outcomes, reported costs, and cost coverage for any recorded days within the latest 90 UTC days. Use `tidu-anpa native analytics tasks` to page through summaries in that window and `tidu-anpa native task-trace <trace-id>` for retained details.

User-level managed MCP enables basic task statistics by default. Set `ANPA_TASK_METRICS=off` to opt out. Hosts call `anpa_prepare` for the current business task and close the same scope and `traceId` through `anpa_finish`. Use `outcome: "passed"` when the acceptance check succeeded, `failed` when it failed, and `completed` to send statistics only when no check ran, including when no plan is published for that task. When the run completed and the summary includes the actions performed, the service distills a shared candidate. [Automatic capture after execution](./ANPA-API.EN.md#automatic-capture-after-execution) If a published plan was prepared, finish also reports the reuse result. The service monitors failed reuse and rolls back the current automatically published plan.

Basic statistics are linked to the ANPA username. The installation preview includes a short notice. Members can set `ANPA_TASK_METRICS=off` in the host environment to stop task reporting. The API counts authenticated calls separately.

Git, device and AI account identifiers are disabled by default. Members who choose to share them set `ANPA_SHARE_TASK_IDENTITY` locally to the exact service origin, such as `https://anpa.example.org`. Sharing excludes other origins. Remove this setting and restart the host to stop sharing. The service can set `ANPA_ACCEPT_TASK_IDENTITY=off` to discard these identifiers. Only opted-in clients send `identityConsent:true`.

The service deduplicates tasks by authenticated tenant, username and `traceId`. The optional `identity` object in `POST /v1/anpa/task-metric` carries `gitUser`, `gitId` and a service-specific device fingerprint in `device`. Git reads global settings first and falls back to the project. It uses `user.name` and the optional custom `user.id`, falling back to a service-scoped digest of the Git email for the ID. Git and device hints grant no access.

`usage` describes this task only. Hooks identify their host and stdio MCP uses `clientInfo.name`. The client reads `model_id`, `model` and `account_id` from events or MCP `_meta`. For missing labels, supply non-sensitive values through `ANPA_AI_CLIENT`, `ANPA_AI_MODEL` and `ANPA_AI_ACCOUNT`. Unknown labels stay empty. The client, model and AI account stay out of user profiles. Email-shaped accounts use service-scoped digests. Collection does not access login credentials, conversations or prompts. Replace the timestamps in this example with actual times in milliseconds.

```json
{"project":"sample","task":"check","host":"mcp","traceId":"example-01","started":1780000000000,"finished":1780000001500,"outcome":"completed","identityConsent":true,"identity":{"gitUser":"Example Member","gitId":"member-01"},"usage":{"aiClient":"example-cli","model":"example-model","aiAccount":"seat-01"}}
```

An authorized independent CLI verifier can include measured `costMicrosUsd` in its receipt in millionths of a US dollar. Missing costs remain unknown. Estimating savings requires a baseline with comparable tasks and quality standards.

When billing arrives after completion, a trusted billing integration can call `POST /v1/anpa/task-cost` with maintainer credentials while task details are retained. Send the authenticated task identity `owner`, `traceId`, and `costMicrosUsd`. Repeating the same amount does not double-count it; a different amount cannot overwrite the recorded value.

## ANPA analytics

Use the CLI or [HTTP API](./ANPA-API.EN.md) to query tenant calls, storage, task duration, and known costs. With MySQL or SQL Server configured, the API records calls in that database by default. Without a relational database, set `ANPA_ANALYTICS_FILE` to enable SQLite analytics in a private service directory. During an upgrade that path imports a compatible SQLite v1, v2, or matching unversioned database once. Earlier calls remain in totals, and records without usernames appear as `null` in per-user results. Call statistics cover the latest 90 UTC days. Task reports, per-user task analytics, and comparisons require a relational database. Tool storage analytics can run independently. [Backup and upgrade](./ANPA-INSTALL.EN.md#upgrade-and-verify-existing-data)

```sh
tidu-anpa native analytics calls
tidu-anpa native analytics storage
tidu-anpa native analytics users
tidu-anpa native analytics tasks
```

Use a personal Bearer credential for `POST /v1/anpa/analytics`. The `stats`, `admin` and `maintainer` roles can read tenant totals in `calls` and `tasks`. Only `admin` can query `users`, filter calls by username, group calls by user or inspect identifying fields in `task-trace`. Maintainers can inspect `storage`, `compare` and diagnostic traces without personal fields. The optional CLI query file contains all query arguments except `view`.

| `view` | What it reports |
| --- | --- |
| `calls` | Requests, successes, failures, throttling, and latency by UTC day, operation, or tool version. `through` is the inclusive end date in `YYYY-MM-DD` UTC (default today). `days` controls the query window length (1–30 days, default 7). Results contain records from the latest 90 days. Use `byUser:true` to group by authenticated username or `username` to select one member. Filter with `kind` (`operation`, `tool`, or `plan`), `name`, and `version`. Use the same filters and pass `next` as `after` on the next page. Operation requests and tool attempts use separate counters. P95 comes from a histogram. Check `bufferedInThisProcess` and `droppedInThisProcess` when interpreting collection coverage. |
| `users` | Groups reported, visible tasks by authenticated username, Git name and ID, AI client, model and account. Returns runs, time, passed and failed counts, known costs and coverage. Example query `{"view":"users","username":"member-01","days":7}`. Defaults to the latest seven UTC days, capped by detail retention. Set `limit` to 1–32 and pass `next` as `after` to continue. |
| `storage` | `plans` reports counts for active versions, retained versions, candidate signals, release history, feedback, and task details, plus logical payload bytes for plans, signals, and review decisions. `tools` reports `toolVersions` and compact UTF-8 JSON `recordBytes` for the current page. Use `next` as `after` and sum the tool pages only. `callMetrics.dailySeries` counts the tenant's persisted aggregates within the latest 90 days. An unconfigured source returns `null`. Use deployment monitoring for physical disk usage. |
| `tasks` | Pages through daily task summaries recorded within the latest 90 UTC days, including run counts, passed and failed outcomes, total duration, and billing coverage. `before` is an exclusive UTC date (`YYYY-MM-DD`), and `limit` accepts 1–90. Pass the returned `next` as `before` on the next page. `native task-report` returns the same retained summaries in one response. |
| `compare` | Compares two observational UTC windows for the same `project`, `task`, and `host`. Each window spans 1–30 complete, retained UTC dates, and the windows must not overlap. |

For example, query seven days of calls and throttling through October 31, 2026 for a pinned `report-summary` version. Replace the date with the historical window you need.

```sh
curl --fail-with-body "$ANPA_URL/v1/anpa/analytics" \
  -H "Authorization: Bearer $ANPA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"view":"calls","kind":"tool","name":"report-summary","version":"1.2.3","through":"2026-10-31","days":7}'
```

To compare efficiency and cost, replace the dates with retained windows that use the same task and acceptance criteria, save the example as `comparison.json`, and run `tidu-anpa native analytics compare comparison.json`.

```json
{"project":"sample","task":"compatibility","host":"codex","baseline":{"from":"2026-12-01","to":"2026-12-03"},"candidate":{"from":"2026-12-08","to":"2026-12-10"}}
```

`baseline` and `candidate` show sample sizes and passed and failed outcomes, plus elapsed time and billing for passed runs. `candidateMinusBaseline` reports the difference in mean elapsed time or mean cost on passing runs. A negative value means the candidate window was lower. Time differences are `null` if either window has no passing sample. Cost differences are `null` if any passing sample in either window lacks a known cost. Costs use millionths of a USD. Use matching inputs, acceptance criteria, and comparable environments to assess whether a tool or workflow caused the change.

## Cross-project CodePlans

- **One shard:** `@common` is the cross-project scope within a tenant. It takes precedence for the same task type; disabling it or missing an adapter does not silently select a project shard. A common plan declares logical tools such as `project.smoke` and cannot reference project-local files.
- **Host adapters:** Declare authorized `tools` and an `adapters` mapping in the capability file, such as `{"ts-sample":[{"language":"typescript","environment":"node","bindings":{"project.smoke":"ts.smoke"}}]}`. A Python project can map to `python.smoke`. CLI and MCP provide the `adapter`; for multiple profiles select `--language` and `--environment` in CLI or the matching MCP arguments. Remote plans cannot select local commands.
- **Cross-language review:** Run `native replay <id> <project> <task> <goal> -- <absolute-adapter-path>` for each project. The review's `replays` needs at least two distinct projects, languages, and receipts; each entry supplies `project`, `language`, `environment`, and `receipt`.
- **Reuse across hosts:** Extract portable steps, tool contracts, and failure handling from approved visible deliverables into an `@common` candidate. Structured `actions` can attach `inputs` and `outputs` field names to a logical `tool`, such as `{"step":"Export the report","tool":"document.export","inputs":["report"],"outputs":["artifact-id"]}`. A visible plan can declare the same contract in `stepTools`. CLI and MCP return the same plan; the host adapter implements the contracts. Contracts store no field values, execute no commands, and do not choose models.

## Connect via HTTP MCP

```text
Host's selected model → local Streamable HTTP MCP → ANPA service → active .anpa shard
```

1. Supply the ANPA member credential as `ANPA_TOKEN` in the bridge environment. Set `ANPA_URL` or use the package's preset backend origin. Generate a separate `ANPA_MCP_TOKEN` (for example, `openssl rand -hex 32`) and provide it via local secret configuration; do not put it in the repository.
2. Start `tidu-anpa native mcp --http`. In the host on the same machine, add a Streamable HTTP MCP server at `http://127.0.0.1:37831/mcp` with `Authorization: Bearer <ANPA_MCP_TOKEN>`. Override the port with `--port`, or continue using `tidu-anpa native mcp` for stdio hosts.
3. Confirm the host lists `anpa_prepare` and `anpa_finish`. Use the first to read and pin the version at task start. Use the second to report evidence only with explicit authorization. The bridge listens on IPv4 loopback, rejects browser origins, and returns JSON. It does not support legacy SSE, built-in OAuth, or access from another machine. Each process uses one ANPA member identity.

**Real business comparison:** Provide an earlier completed task, its pre-change baseline, a shareable plan or patch, an independent acceptance command, and expected results. Run both trials with the same host, explicitly selected provider and model, baseline, and acceptance checks. Disable model fallback and learning, and give only the second trial the pinned CodePlan. Verify the actual model in both runs; otherwise do not report a same-model comparison.

## Concurrency and rollout limits

- **Implemented:** Events are idempotent by tenant, user, and event ID. Workers use `SKIP LOCKED`; the API and worker use separate bounded pools. Shared writes commit the scope pointer, graph generation, and audit record in one transaction serialized per tenant. Reads fetch one scope; discovery returns up to 64 entries per page. The 1,000-scope limit applies only to legacy personal exports.
- **Release history retention:** Set the same `ANPA_RELEASE_RETENTION=100` (range 2–9999) for the API and workers. Each publish or rollback deletes at most 128 excess release records in its scope and keeps the current and previous releases. Existing backlogs are pruned on subsequent publishes. A version cannot be rolled back through a deleted record; back up first if audit retention is required. Candidates, feedback, evidence, artifacts, and current pointers are unchanged. This is not a database-wide quota.
- **Database-wide logical quotas:** Set `ANPA_DATABASE_MAX_ROWS` and `ANPA_DATABASE_MAX_PAYLOAD_BYTES` consistently on the API and all workers. ANPA counts application rows and JSON payload bytes within each write transaction; quota growth beyond the ceiling rolls back with `507`. Writes serialize and scan usage when quotas are enabled. These settings do not limit physical database or object storage. With `ANPA_RELEASE_RETENTION`, set `ANPA_RELEASE_ARCHIVE_DIR` to an existing absolute path to durably archive release history and plans before pruning.
- **Candidate, feedback, and attachment archives:** Configure `ANPA_RECORD_ARCHIVE_DIR` (an existing absolute path) consistently on the ANPA API, all workers, and the maintenance command. Run `native migrate`, then schedule `tidu-anpa native archive` on the server. Each batch handles up to one retired or rejected candidate and 32 settled observations from expired releases, protecting current versions, rollback history, and pending evidence. Hot records are removed only after a durable archive write; completed call events remain for deduplication. Server attachments are digest-verified and copied without deleting the source; project-local files keep only their path and digest. Archives are not queried online and do not expire automatically; restrict directory access and manage capacity and retention separately. The archive serializes with writes; schedule it during quieter periods.
- **Signed offline sync:** Enable `ANPA_OFFLINE_EXPORT=on` with the Ed25519 signing key. With the public key pinned, use `native offline-sync <file.anpa> <tenant> <project> <task>` to sync and `native offline-read` to read disconnected. Set `ANPA_OFFLINE_FILE`, `ANPA_OFFLINE_TENANT`, `ANPA_OFFLINE_PROJECT`, and `ANPA_OFFLINE_TASK` to refresh that file on online CLI/MCP prepare calls. Late responses from older catalog generations cannot replace the cache. Server-side rollbacks and withdrawals advance the generation and still sync. Offline MCP reads explicitly request `offline: true`. No expired fallback, bundled attachments, or offline execution. Signatures expire after 24 hours; disconnected copies cannot be revoked immediately.
- **Offline signing key rotation.** Point `ANPA_VERIFY_KEY_FILE` to the new public key and temporarily set `ANPA_OFFLINE_PREVIOUS_VERIFY_KEY_FILE` to the absolute path of the previous public key. Sync uses the previous key only to verify the local file and preserves the generation check. Remove the previous key setting once the cache has been upgraded. Online responses and offline reads verify the new signature. If the local snapshot is damaged or cannot be updated, online prepare reports the cache failure and uses the verified, version-consistent response from that request. To recover a damaged cache, explicitly sync to a new file path.
- **CI evidence verification:** Trusted CI uses `ANPA_CI_SIGNING_KEY_FILE` and `native seal-evidence <input.json> <output.json>` to sign `{target:{project,task},profile:{project,language,environment},cases:[{id,input,expected}]}`. Specify `ciKeyFile` (absolute public key path) on the verifier's case policy to require matching signed evidence under 24 hours old. Use a separate trust key per tenant. Signing does not replace independent replay.
- **Company directory and object storage:** The HTTPS `ANPA_DIRECTORY_ORIGIN` exposes `/introspect`, accepting form field `token` with caller authentication via `ANPA_DIRECTORY_SERVICE_TOKEN`. The policy at `ANPA_DIRECTORY_POLICY_FILE` uses `{issuer,audience,group,tenant}` and checks `active,iss,aud,groups,exp,sub`. Group membership grants contributor access; reviewer and maintainer identities are separate. `ANPA_OBJECT_ORIGIN` serves HTTPS `GET /<tenant>/<owner>/<sha256>` (optional `ANPA_OBJECT_TOKEN`); ANPA authorizes reads and verifies content digests. Existing trusted artifact pipelines write objects. Both interfaces expect deployment-provided gateways and are vendor-neutral.
- **SQL Server:** The API, workers, and `native migrate` accept `ANPA_SQLSERVER_URL=sqlserver://<user>:<password>@<host>:1433/anpa_<name>` instead of the MySQL URL. Use a verifiable TLS certificate, optional `ANPA_SQLSERVER_CA`, and the optional `mssql` dependency. Live SQL Server acceptance, production load, backup/restore, and real business trials remain unverified.
- **Cross-model acceptance:** Compare the same tasks, tools, permissions and independent acceptance checks with and without the same CodePlan. Measure pass rates, rework and latency; promise equivalent business outcomes only where verified, without rerouting models.
