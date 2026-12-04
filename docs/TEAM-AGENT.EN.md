# Lightweight Team Agent

[简体中文](./TEAM-AGENT.md) · [Local development](./LOCAL-DEVELOPMENT.EN.md)

Team mode runs a separate Tidu Agent. It accepts a delivery goal, plans and replans with a server-side model, delegates implementation and checks through CLI or MCP, and closes the task only after independent verification. Personal and enterprise runtimes and their existing CLI/MCP entry points are unchanged. The workstation needs only the sample connection package, not the full Agent.

## AI Native workflow

`Goal → pin project rules → Agent plan → local implementation → local check → independent verification → trace`

- A task pins the project and rules version when it starts. The server generates the next local instruction. The client uses its available model and tools to carry it out without taking over the plan.
- A failed local check or independent verification goes back to the planning model. A planning outage preserves accepted step reports; resuming does not turn a finished step into an unexecuted step. Each task can dispatch up to eight local attempts.
- A successful local check reports the exact Git commit SHA. The task stays in `waiting_verification` until an independent identity checks that revision. Neither a different SHA nor a member's own success report can complete the task. Give verifier credentials only to a trusted reviewer or CI that checks the revision and the required results. The service does not create MRs, trigger CI, merge, or publish.
- `status` returns the trace: rules version, timestamps, actors, planning summaries, client reports, and independent verification. Send only the goal, rules, and necessary summaries—not full chats, source, raw logs, or credentials. Check that each summary can be shared before submitting it.

## Server deployment and local development

Use Node.js 22.14 or newer. Start the built `tidu-team-server` on the server. To develop against source, run the following from the repository root:

```bash
npm install --no-package-lock
node --import tsx packages/tidu/src/team/server.ts
```

Set these variables before launching. Keep real configuration and SQLite data in a dedicated directory outside the repository that only the service account can access. Do not reuse another runtime's database.

| Variable | Value |
| --- | --- |
| `TIDU_TEAM_CONFIG` | Path to the configuration file shown below |
| `TIDU_TEAM_DATABASE` | Absolute path to a dedicated SQLite file; create the parent directory first |
| `TIDU_TEAM_MODEL_URL`, `TIDU_TEAM_MODEL` | Chat Completions-compatible model base URL and name; the model must return the requested JSON |
| `TIDU_TEAM_MODEL_KEY` | Inject only when the model service requires it; not a configuration file or client value |
| `TIDU_TEAM_PORT` | Optional; defaults to `9650` and listens only on `127.0.0.1` |

Sample configuration. The placeholders are not usable credentials. Generate a separate high-entropy token for each actor, for example with `openssl rand -hex 32`:

```json
{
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

- **Automatic CLI execution:** Optionally set `AI_NATIVE_EXECUTOR` to the absolute path of an explicitly approved executable. The client starts it directly without a shell, in the current working directory, and sends one JSON object on stdin containing `taskId`, `goal`, `policy`, and `step`. The executor can use any approved local model or tool. Its stdout must contain only a receipt such as `{"passed":true,"summary":"Checks passed","revision":"<full-commit-sha>"}`; the SHA is required only for a successful `check`. The team token is not passed to the executor. Without an executor, the CLI returns a pending step. Use `report` for manual recovery, and inspect local changes before repeating any operation with an uncertain outcome.
- **MCP continuation:** Configure the host to launch the absolute package executable with `["mcp"]` and inherit the variables from a protected environment. The host uses `team_start`, `team_status`, `team_resume`, and `team_report` against the same task. It must support stdio MCP and authorized local tools to perform the work. The server cannot call back into the host's current model. Use the CLI where host integration is unavailable; the package does not intercept unrelated model calls.
- **Independent verification:** Only a trusted reviewer or CI that has executed the required checks should run `tidu-team-client verify <task-id> <full-commit-sha> pass '<evidence-summary>'` with verifier credentials. Use `fail` and a reason to send the task back for replanning. The verifier, not the local executor, is responsible for the validity of this evidence.

`/v1/team` returns `protocol`, `project`, and `role` for compatibility checks. CLI and MCP share `POST /tasks`, `GET /tasks/:id`, and `POST /tasks/:id/{resume,report}` under that prefix. Verifiers use `POST /tasks/:id/verify`. A start has a `requestId`; a report has a `stepId`. Reuse the same identifier and body to recover from a lost response. Stale updates are rejected. Do not run two local executors on the same pending step: rejecting a duplicate report cannot undo effects in a local workspace.

For hosts that use `mcpServers`, copy this example. Use the same command and arguments for hosts with other configuration formats. The sample supports the classic MCP `initialize` handshake and never writes or overwrites host configuration.

```json
{"mcpServers":{"tidu-team-agent":{"command":"<absolute-path-to-tidu-team-client>","args":["mcp"]}}}
```

For `blocked` tasks, read the last Trace summary. Supply the missing information or narrow the goal, then start a new task.

## Copy the Skill and run a smoke test

Copy the folder containing [`team-agent-client/SKILL.md`](../packages/team-client/skills/team-agent-client/SKILL.md) to the host's Skill directory. It guides the host through an existing connection; it does not install software, store credentials, or override approvals. Run `connect` to check the role and protocol version, then submit a sample goal. A failed check should create a new step and planning summary on the same task. A successful local check should stop at `waiting_verification`; only independent verification of that commit yields `completed`. Test real model and host compatibility in your own deployment.
