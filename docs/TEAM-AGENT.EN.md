# Team workflow platform guide

[简体中文](./TEAM-AGENT.md) · [Local development](./LOCAL-DEVELOPMENT.EN.md)

This guide covers the team workflow platform’s compatibility commands. A standalone Tidu ANPA service handles CodePlans and the shared tool library. Each deployment uses its own data and member credentials. [Install and deploy Tidu ANPA](./ANPA-INSTALL.EN.md) · [Shared tool library](./ANPA-EVOLUTION.EN.md#shared-tool-library)

Tidu ANPA's compatibility commands can connect to the team workflow platform. Members use their existing AI host, model, and local tools to plan, implement, and check changes. The coordination service validates steps, advances tasks, and records the trace. Independent verifiers determine the outcome. No server model is configured by default. Personal and enterprise entry points are unchanged.

## AI Native workflow

`Goal → pin project rules → Agent plan → local implementation → local check → independent verification → trace`

- Each task pins its project and rules version. The `planning` field contains the phase, a versioned planning ID, and an observation when applicable. The client proposes one step for the requested phase. Tidu validates it and issues an execution step ID; the client cannot skip checks or verification.
- A failed local step or rejected verification creates a new planning request with the failure evidence. Accepted reports survive a disconnect; resume the same task. A task can issue up to eight execution steps.
- A successful local check reports the exact Git commit SHA. The task stays in `waiting_verification` until an independent identity checks that revision. Neither a different SHA nor a member's own success report can complete the task. Give verifier credentials only to a trusted reviewer or CI that checks the revision and the required results. The service does not create MRs, trigger CI, merge, or publish.
- The task ID is also its trace ID. A dedicated SQLite database stores one row per task in `team_tasks`, with its state, revision counter, idempotency records, and ordered events. `status` returns the rules version, server timestamps, actors, planning summaries, step results, and verification. It does not collect full prompts, source, raw logs, or credentials and is not a tamper-proof audit log.

## Server deployment and local development

Both paths run the same coordination service. Copy the [example configuration](../config/docker/team.example.json) outside the repository and set the project, rules, and separate identities. Set the SQLite path to a dedicated writable directory rather than reusing another runtime's database. Limit access to the real configuration and data to the service account.

| Variable | Value |
| --- | --- |
| `TIDU_TEAM_CONFIG` | Path to the configuration file shown below |
| `TIDU_TEAM_DATABASE` | Optional override for `storage.path` |
| `TIDU_TEAM_MODEL_URL`, `TIDU_TEAM_MODEL` | Both unset by default; existing server-planning deployments can keep setting both |
| `TIDU_TEAM_MODEL_KEY` | Inject only if that compatibility mode requires it |
| `TIDU_TEAM_PORT`, `TIDU_TEAM_HOST` | Optional; default to `9650` and `127.0.0.1` |

Sample configuration. The placeholders are not usable credentials. Generate a separate high-entropy token for each actor, for example with `openssl rand -hex 32`:

```json
{
  "storage": { "path": "/absolute/path/to/team.sqlite" },
  "policy": {
    "project": "sample-web",
    "version": "1",
    "rules": "Limit edits to the requested page. Run the project checks and record the checked commit."
  },
  "actors": [
    { "id": "developer", "role": "member", "token": "<member-token>" },
    { "id": "reviewer", "role": "verifier", "token": "<distinct-verifier-token>" }
  ]
}
```

Use `curl --fail http://127.0.0.1:9650/health` to check that the process is available. For remote access, put it behind an HTTPS reverse proxy, preserve `Authorization`, and exclude authorization headers and request bodies from proxy logs. Run one instance per database. Use SQLite backup tooling or stop the service before making a file backup. Bump `version` when editing project rules. Replace tokens and restart to revoke old access without removing tasks. An instance serves one project; members can only read their own tasks, while verifiers can see that project's tasks.

## Deployment and installation paths

The Node server and member client require Node.js 22.14 or later. The member package has no runtime npm dependencies, model binding, daemon, or host configuration edits.

<a id="official-npm"></a>

### Option 1: Official npm

Administrators use a published version that includes both packages. Set `TIDU_TEAM_CONFIG` to the configuration path from the preceding section, then run these commands on the server:

```bash
VERSION='<published-version>'
SERVER_DIR="$HOME/.local/share/tidu-team-server"
npm install --prefix "$SERVER_DIR" "@skillnull/tidu@$VERSION"
"$SERVER_DIR/node_modules/.bin/tidu-team-server" --check-config
"$SERVER_DIR/node_modules/.bin/tidu-team-server"
```

Members install only the lightweight package at the same version. Set `AI_NATIVE_URL` to the HTTPS service origin from the administrator and inject a personal `AI_NATIVE_TOKEN` before running `connect`:

```bash
VERSION='<matching-server-version>'
CLIENT_DIR="$HOME/.local/share/tidu-anpa"
npm install --prefix "$CLIENT_DIR" "@skillnull/tidu-anpa@$VERSION"
"$CLIENT_DIR/node_modules/.bin/tidu-anpa" connect
```

**Before the npm release**, use the source deployment path below. To try just the unconfigured official client, run `npm install --no-package-lock` and `npm pack --workspace @skillnull/tidu-anpa` from the repository root. Replace the package name above with the generated `.tgz` file's absolute path.

<a id="internal-npm"></a>

### Option 2: Customize the source and publish to internal npm

**1. Deploy the coordination service on the intranet.** Set project rules, member identities, and SQLite in the configuration file above. Customize code or the Skill in your team's source checkout when needed. For a Node deployment, set `TIDU_TEAM_CONFIG` and run these commands from the repository root:

```bash
npm install --no-package-lock
npm run build:tidu
node packages/tidu/dist/team/server.js --check-config
node packages/tidu/dist/team/server.js
```

For local development, use `node --import tsx packages/tidu/src/team/server.ts`. Run the production process under a service manager or container. If the server cannot reach npm, build the [npm-free self-host bundle](./SELF-HOST.EN.md) on a build machine and transfer the image to the intranet. Expose the service through an internal HTTPS reverse proxy, for example at `https://anpa.example.test`.

**2. Pack the client on a build machine, then publish it to the private registry.** Work from the repository root. If the build machine does not have the dependencies yet, run `npm install --no-package-lock` first. It also needs `tar`. Use your team's own scope. Set `--url` to the ANPA service origin and `--project` to the server's `policy.project`. `--registry` is the npm distribution URL, not the ANPA service URL. Put the output directory outside the source checkout.

```bash
ANPA_SCOPE='@example-team'
ANPA_REGISTRY='https://npm.example.test/repository/team/'
ANPA_DIST="$(mktemp -d)"
ANPA_VERSION="$(node -p "require('./packages/tidu-anpa/package.json').version")"
npm run pack:anpa:internal -- \
  --scope "$ANPA_SCOPE" --registry "$ANPA_REGISTRY" \
  --url 'https://anpa.example.test' --project 'sample-web' --output "$ANPA_DIST"
```

This creates a `.tgz` without publishing. It uses the source version and includes the CLI, MCP entry point, and Skill. It embeds only the default service URL and project, not `team.json` or any member or verifier token. Before publishing, authenticate to the private registry with the team's publisher account and map the scope to that registry. Do not use the official release command or upload the internal artifact to a public registry.

```bash
(
  cd "$ANPA_DIST" &&
  test "$(npm config get "${ANPA_SCOPE}:registry")" = "$ANPA_REGISTRY" &&
  npm publish "./${ANPA_SCOPE#@}-tidu-anpa-$ANPA_VERSION.tgz" \
    --registry "$ANPA_REGISTRY" --access restricted
)
```

**3. Members install from the internal registry.** The administrator provides the scope, registry URL, and version. Members connect to the intranet and authenticate to the registry with read access. For example, `npm login --scope "$ANPA_SCOPE" --registry "$ANPA_REGISTRY"` also associates the scope with the registry. The npm download credential and the ANPA member credential are separate.

```bash
ANPA_SCOPE='@example-team'
ANPA_REGISTRY='https://npm.example.test/repository/team/'
ANPA_VERSION='<team-release-version>'
CLIENT_DIR="$HOME/.local/share/tidu-anpa-team"
npm install --prefix "$CLIENT_DIR" --registry "$ANPA_REGISTRY" \
  --no-audit "$ANPA_SCOPE/tidu-anpa@$ANPA_VERSION"
"$CLIENT_DIR/node_modules/.bin/tidu-anpa" connect
```

Inject a personal `AI_NATIVE_TOKEN` before running `connect`. There is no need to set `AI_NATIVE_URL` or `AI_NATIVE_PROJECT`. If either endpoint uses an internal CA, trust that CA through `NODE_EXTRA_CA_CERTS` before starting npm or the Agent instead of disabling TLS verification. `connect` should report the expected project, protocol, and `member` or `verifier` role.

## Connect over CLI or MCP

CLI and MCP share connection settings. Explicit `AI_NATIVE_URL` and `AI_NATIVE_PROJECT` each override the corresponding package default. Check both when switching deployments. The official package has no defaults and `AI_NATIVE_PROJECT` is optional. For local development you can use `http://127.0.0.1:9650`. Always inject `AI_NATIVE_TOKEN` through a protected process environment, not shared configuration, command arguments, or the Skill. Use the installed command path from the preceding section or use `node --import tsx packages/tidu-anpa/src/cli.ts` for source development.

If you used the old example, switch to the new package name and `tidu-anpa`. The package retains `tidu-team-client` as a compatibility command. If a previous global install owns that name, use the isolated path instead of forcing an overwrite.

```bash
tidu-anpa connect
tidu-anpa run 'Improve empty-state feedback on the sample page'
tidu-anpa status <task-id>
tidu-anpa resume <task-id>
```

- **Manual CLI:** When `planning` is present, run `tidu-anpa plan <task-id> <planning-id> '<summary>' '<instruction>'`. If clarification is required, use `block <task-id> <planning-id> '<reason>'`. When `step` is present, execute locally and use `report`.
- **Automatic CLI:** Set `AI_NATIVE_EXECUTOR` to the absolute path of an approved executable. The client starts it without a shell, omits the team token, and writes `taskId`, `goal`, `policy`, and either `planning` or `step` to stdin. For planning, stdout returns `{"summary":"...","instruction":"..."}` or `{"blocked":true,"summary":"..."}`. For execution, it returns `{"passed":true,"summary":"...","revision":"<full-commit-sha>"}`; a SHA is required only for a successful check. Inspect local changes before resuming an operation with an uncertain outcome.
- **MCP continuation:** Configure the host to launch the absolute client path with `["mcp"]`. Use `team_start` or `team_resume` to get the task. When `planning` is present, call `team_plan`. When `step` is present, use authorized local tools and call `team_report`. The server does not call back into the host model or intercept unrelated model calls.
- **Independent verification:** Only a trusted reviewer or CI that has executed the required checks should run `tidu-anpa verify <task-id> <full-commit-sha> pass '<evidence-summary>'` with verifier credentials. Use `fail` and a reason to send the task back for replanning. The verifier, not the local executor, is responsible for the validity of this evidence.

`/v1/team` returns `protocol`, `project`, and `role`. CLI and MCP share `POST /tasks`, `GET /tasks/:id`, and `POST /tasks/:id/{resume,plan,report}`. Verifiers use `POST /tasks/:id/verify`. Starts, proposals, and reports use `requestId`, `planningId`, and `stepId`, respectively. Reuse the same identifier and body to recover from a lost response. Do not run two executors on one step: rejecting a stale write does not undo local changes.

For hosts that use `mcpServers`, copy this example. Use the same command and arguments for other configuration formats. The Agent supports the classic MCP `initialize` handshake and never writes or overwrites host configuration. To migrate an existing setup, replace the command path; the `team_*` tool names stay the same.

```json
{"mcpServers":{"tidu-anpa":{"command":"<absolute-path-to-tidu-anpa>","args":["mcp"]}}}
```

For `blocked` tasks, read the last Trace summary. Supply the missing information or narrow the goal, then start a new task.

## Copy the Skill and run a smoke test

Copy `skills/tidu-anpa` from the npm package ([source](../packages/tidu-anpa/skills/tidu-anpa/SKILL.md)) to the host's Skill directory. It guides the host through an existing connection; it does not install software, store credentials, or override approvals. Run `connect` to check the role and protocol version, then submit a sample goal. A failed check should create a new step and planning summary on the same task. A successful local check should stop at `waiting_verification`; only independent verification of that commit yields `completed`. Test real model and host compatibility in your own deployment.
