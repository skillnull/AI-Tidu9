# Lightweight Team Agent

[简体中文](./TEAM-AGENT.md) · [Local development](./LOCAL-DEVELOPMENT.EN.md)

Team mode runs a separate Tidu Agent with no server model configured by default. A workflow connected over CLI or MCP proposes plans, implements changes, and runs checks with the client's existing model and tools. Tidu validates each step, controls progression, records the trace, and requires independent verification. Personal and enterprise runtimes and their existing entry points are unchanged.

## AI Native workflow

`Goal → pin project rules → Agent plan → local implementation → local check → independent verification → trace`

- Each task pins its project and rules version. The `planning` field contains the phase, a versioned planning ID, and an observation when applicable. The client proposes one step for the requested phase. Tidu validates it and issues an execution step ID; the client cannot skip checks or verification.
- A failed local step or rejected verification creates a new planning request with the failure evidence. Accepted reports survive a disconnect; resume the same task. A task can issue up to eight execution steps.
- A successful local check reports the exact Git commit SHA. The task stays in `waiting_verification` until an independent identity checks that revision. Neither a different SHA nor a member's own success report can complete the task. Give verifier credentials only to a trusted reviewer or CI that checks the revision and the required results. The service does not create MRs, trigger CI, merge, or publish.
- The task ID is also its trace ID. A dedicated SQLite database stores one row per task in `team_tasks`, with its state, revision counter, idempotency records, and ordered events. `status` returns the rules version, server timestamps, actors, planning summaries, step results, and verification. It does not collect full prompts, source, raw logs, or credentials and is not a tamper-proof audit log.

## Server deployment and local development

Deploy the [npm-free self-host bundle](./SELF-HOST.EN.md) on the server. Only source development needs Node.js 22.14 or newer. Run the following from the repository root:

```bash
npm install --no-package-lock
node --import tsx packages/tidu/src/team/server.ts
```

Set these variables before launching. Keep real configuration and SQLite data in a dedicated directory outside the repository that only the service account can access. Do not reuse another runtime's database.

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

## Example npm package: copy, pack, and install

The [sample package](../packages/team-client) is standalone TypeScript: **no runtime npm dependencies, model binding, daemon, or host configuration edits**. `private: true` prevents accidental publication. You do not need to copy the Tidu repository.

1. Copy `packages/team-client` to a separate directory without `node_modules`, `dist`, or local credentials. Preserve the license and its obligations. Rename the package if needed. Only change `private` or publication settings if you explicitly intend to distribute your copy. This project does not publish the sample.
2. Run `npm install`, `npm test`, and `npm pack` in the copy. The tarball contains compiled entry points and the copyable Skill, not compiled tests.
3. **Prefer an isolated install.** Use `npm install --prefix "$CLIENT_DIR" "$PACKAGE_ARCHIVE"` with your actual absolute directory and archive paths. Run `"$CLIENT_DIR/node_modules/.bin/tidu-team-client" --help`. This does not change global npm settings or require a `PATH` edit. You can also use `node` to run `dist/cli.js` inside the installed package.

An npm scope isolates the package name, **not the executable name**. The sample uses `tidu-team-client`, separate from existing Tidu commands. Use an absolute path from the isolated install to avoid command resolution conflicts. If you install globally, run `command -v tidu-team-client` first. If the name is taken, use the isolated install or rename `bin` in your copy; do not force an overwrite. The sample neither scans nor changes any other npm package or Skill.

## Connect over CLI or MCP

Inject `AI_NATIVE_URL` (an HTTPS service origin; `http://127.0.0.1:9650` is allowed for local development) and `AI_NATIVE_TOKEN` (the member's credential). Optionally pin the expected project with `AI_NATIVE_PROJECT`. Keep credentials out of shared configuration, command arguments, and the Skill. Replace the command below with your installation's absolute path. For source development, use `node --import tsx packages/team-client/src/cli.ts` instead.

```bash
tidu-team-client connect
tidu-team-client run 'Improve empty-state feedback on the sample page'
tidu-team-client status <task-id>
tidu-team-client resume <task-id>
```

- **Manual CLI:** When `planning` is present, run `tidu-team-client plan <task-id> <planning-id> '<summary>' '<instruction>'`. If clarification is required, use `block <task-id> <planning-id> '<reason>'`. When `step` is present, execute locally and use `report`.
- **Automatic CLI:** Set `AI_NATIVE_EXECUTOR` to the absolute path of an approved executable. The client starts it without a shell, omits the team token, and writes `taskId`, `goal`, `policy`, and either `planning` or `step` to stdin. For planning, stdout returns `{"summary":"...","instruction":"..."}` or `{"blocked":true,"summary":"..."}`. For execution, it returns `{"passed":true,"summary":"...","revision":"<full-commit-sha>"}`; a SHA is required only for a successful check. Inspect local changes before resuming an operation with an uncertain outcome.
- **MCP continuation:** Configure the host to launch the absolute client path with `["mcp"]`. Use `team_start` or `team_resume` to get the task. When `planning` is present, call `team_plan`. When `step` is present, use authorized local tools and call `team_report`. The server does not call back into the host model or intercept unrelated model calls.
- **Independent verification:** Only a trusted reviewer or CI that has executed the required checks should run `tidu-team-client verify <task-id> <full-commit-sha> pass '<evidence-summary>'` with verifier credentials. Use `fail` and a reason to send the task back for replanning. The verifier, not the local executor, is responsible for the validity of this evidence.

`/v1/team` returns `protocol`, `project`, and `role`. CLI and MCP share `POST /tasks`, `GET /tasks/:id`, and `POST /tasks/:id/{resume,plan,report}`. Verifiers use `POST /tasks/:id/verify`. Starts, proposals, and reports use `requestId`, `planningId`, and `stepId`, respectively. Reuse the same identifier and body to recover from a lost response. Do not run two executors on one step: rejecting a stale write does not undo local changes.

For hosts that use `mcpServers`, copy this example. Use the same command and arguments for hosts with other configuration formats. The sample supports the classic MCP `initialize` handshake and never writes or overwrites host configuration.

```json
{"mcpServers":{"tidu-team-agent":{"command":"<absolute-path-to-tidu-team-client>","args":["mcp"]}}}
```

For `blocked` tasks, read the last Trace summary. Supply the missing information or narrow the goal, then start a new task.

## Copy the Skill and run a smoke test

Copy the folder containing [`team-agent-client/SKILL.md`](../packages/team-client/skills/team-agent-client/SKILL.md) to the host's Skill directory. It guides the host through an existing connection; it does not install software, store credentials, or override approvals. Run `connect` to check the role and protocol version, then submit a sample goal. A failed check should create a new step and planning summary on the same task. A successful local check should stop at `waiting_verification`; only independent verification of that commit yields `completed`. Test real model and host compatibility in your own deployment.
