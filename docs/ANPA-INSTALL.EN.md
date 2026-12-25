# Install and deploy Tidu ANPA

[简体中文](ANPA-INSTALL.md) · [Open the admin dashboard](#open-the-admin-dashboard) · [Connect your workstation](ANPA-LOCAL-ONBOARDING.EN.md) · [ANPA usage guide](ANPA-EVOLUTION.EN.md) · [HTTP API reference](ANPA-API.EN.md)

The standalone `@skillnull/tidu-anpa` package provides the CLI, MCP integration, and local driver. The server can store published records in MySQL or SQL Server. The desktop driver runs on the target Mac, and the server hosts the team catalog. [Desktop setup](./ANPA-API.EN.md#desktop-demonstration-and-reuse)

| Path | Use it when |
| --- | --- |
| [A. Install directly from npm](#a-install-directly-from-npm) | A public or private package is available for a local trial or to connect to an existing service |
| [B. Build locally and deploy remotely](#b-build-locally-and-deploy-remotely) | The package is not published, the server cannot reach public npm, or you need a preset internal service URL |

## Open the admin dashboard

The ANPA API serves the dashboard at `/v1/anpa/dashboard`. The page then loads same-origin `/v1/anpa/dashboard.css` and `/v1/anpa/dashboard.js`. Run a server version that includes the web dashboard. Sign in through the browser with an ANPA account. A regular account sees CodePlan and Tools and Capabilities. An administrator sees every section.

The current tab keeps a server-encrypted sign-in ticket in `sessionStorage` and reuses it on reload. Signing out clears the tab's ticket. Sign in again after a server restart, credential revocation, or a role change.

| Setup | Browser address |
| --- | --- |
| Run the API on your computer | `http://127.0.0.1:9651/v1/anpa/dashboard`. If you change `serve --port`, use the configured port. |
| Run the API on a server or in a container | `https://anpa.example.com/v1/anpa/dashboard`. Use the API's actual HTTPS host and port. |
| Install the npm client and connect to an existing team service | Open the team service's HTTPS origin with `/v1/anpa/dashboard` appended. |

**Run locally.** Install a version of `@skillnull/tidu-anpa` that includes the web dashboard, then create a private directory outside the checkout. Follow the server setup steps to prepare an administrator identity file. Use absolute paths for the identity file and the local SQLite account database, then start the service. SQLite can create the account database on first startup. To view a team's published tools, CodePlans, and capabilities, open the team service that stores them or connect your API to the corresponding data sources. [Configure the administrator identity](#3-initialize-the-database-and-start-the-services)

```bash
ANPA_IDENTITIES_FILE=/absolute/private/path/identities.json \
ANPA_ACCOUNTS_FILE=/absolute/private/path/accounts.sqlite \
  tidu-anpa serve --port 9651
```

**Deploy remotely.** Have the HTTPS gateway forward `/v1/anpa/` to the API without rewriting the path and preserve `Authorization`, cookies, and `anpa-dashboard-session`. The dashboard page, stylesheet, and script load with `GET`. Sign-in and details use same-origin `POST`, including `/v1/anpa/users` for the account list. After deploying, confirm that the page, `/v1/anpa/dashboard.css`, and `/v1/anpa/dashboard.js` all open on the actual domain, then sign in with an ANPA account and load an item to verify the data requests. For a private certificate, follow the deployment operator's fingerprint and trust procedure before opening the dashboard in a browser.

If the CLI is already connected, a successful `tidu-anpa dash` prints the browser address. When you set `ANPA_URL`, use the service origin, such as `https://anpa.example.com`.

The dashboard displays totals in cards and uses tabs for collections. Search, the result count, and page controls share one toolbar. Page sizes are 10, 20, or 50 rows. Open an item's details and select a version to scroll through all its steps, acceptance criteria, progress, and results. Select a node in the workflow diagram to jump to its row. Click outside the drawer to close it. Published CodePlans, tools, shared capabilities, and desktop capabilities show how many times they were used during retention. A regular account sees the count only. An administrator can open Calls on the right, or the count, to list when the item was used, the ANPA account, and the GitLab account in a separate table. A host-executed tool counts a use when it is dispatched to an authorized host. An administrator can open a user's tasks from the user list and select a task to review its execution and acceptance. An administrator can open hit details to see the published items that account used and when they were last used, then open a count to see the matching times and account. An administrator can expand Host Access to see that account's connection diagnosis and each host's connection status. A host that has not reported appears as unreported. If no host is linked after registration, the service asks the local machine to keep repairing, and a background check diagnoses the gap when the account is still unlinked after 5 minutes. Install, registration, or a single API call starts the user resident service, which then inspects hosts on a timer and applies client upgrades. After the machine is running a client that contains this service, one successful API call starts the resident service and repairs host access. Plans, tools, candidates, desktop capabilities, accounts, and task groups on the dashboard each show a record time.

Tools and Capabilities has three views. By Tool shows one row per tool. An administrator also sees a candidate that does not yet match a published tool as its own row. Each row shows a description of the purpose, shared capability, execution location, and input and output fields. If the stored description only repeats the tool or capability name, the dashboard builds the description from those contract fields. An administrator can open Calls on the right to see the caller table. By Shared Capability groups published tools by purpose and shows the same description. Desktop Capabilities shows actions that can run on a computer, their review status, and that those actions run on an authorized computer.

An administrator can open a row in API Calls to see each business caller's call count, successes, failures, and rate limits for that operation and reporting date. Details show the ANPA account and the GitLab account. Outside the user list, other lists show only the GitLab account name. The statistics aggregate calls by day, operation, and caller. The latest call is displayed in Beijing time to the millisecond. Historical daily aggregates display the date. Daily totals still use the service reporting date. Task statistics show runs, passes, failures, and cost, and omit duration.

The administrator user list, user total, GitLab task groups, task summary, and API call statistics cover business accounts. The user list also shows each account's source and GitLab association. Use `tidu-anpa users --ops` to list server operations accounts separately.

### Link GitLab accounts

ANPA reads the installer's GitLab account during registration, host connection, and task preparation. It reads the Git configuration on this computer: `gitlab.user`, `user.name`, or the account name in `user.email`, plus `gitlab.url`, `gitlab.host`, or a GitLab `remote.*.url` from the current repository, the user home directory, and other local repositories. If the current repository points at GitHub, ANPA continues with GitLab remotes from the other local repositories. If the local Git configuration is incomplete, it then reads the local account record and the GitLab CLI. Existing accounts refresh on the next connection or task without registering again.

The dashboard shows the automatically read GitLab account. Optional `ANPA_GITLAB_BINDINGS_FILE` can still supply a stable user ID. Without that file, the service groups accounts by instance origin and username.

```json
{
  "example-tenant": {
    "anpa-account": {
      "origin": "https://gitlab.example",
      "id": "42",
      "username": "example-member"
    }
  }
}
```

Task groups use the GitLab instance origin and account. An internal GitLab HTTP origin can serve as identity metadata. ANPA still uses its separate HTTPS endpoint. After the locally read account changes, that account's historical tasks also appear in the matching group. [Task reporting API](./ANPA-API.EN.md#task-content-and-paging)

<a id="npm-install"></a>
## A. Install directly from npm

**Prerequisites:** Node.js 22.14 or later, npm, and a published package version. Check with `node --version` and `npm --version`.

`npm install` installs the package locally. It does not start a service or modify host settings. For a local trial, run the synthetic demo. To use published team plans, connect to the team service and confirm workspace integration.

After connecting, use `native network-entry` to discover enabled catalogs and `native entry` to read the bundled shared plan entry offline. [Entry formats](./ANPA-API.EN.md#capability-network-entry)

1. **Public npm:** Query the registry and install the package. For `E404`, check the registry, package name, and version. If the public package is unavailable, use the team's private package or path B rather than installing a similarly named package.

   ```bash
   npm view @skillnull/tidu-anpa dist-tags --registry https://registry.npmjs.org/
   npm install -g @skillnull/tidu-anpa --registry https://registry.npmjs.org/
   tidu-anpa --help
   ```

   Teams should pin an approved version by appending `@VERSION` to the package name. If the global prefix is not writable, use a user-level Node/npm installation rather than running ANPA as an administrator.

   **Private npm:** Ask your team for the npm registry, approved package name and version, ANPA service origin, member token, project, and task type. Once you have network access and registry authentication, run the following with your team's values:

   ```bash
   npm view @company/tidu-anpa@1.2.3 version --registry https://npm.example.com/
   npm install -g @company/tidu-anpa@1.2.3 --registry https://npm.example.com/
   tidu-anpa --help
   ```

   `pack:anpa:internal --native` defaults to `tidu-anpa`. If the team uses `--command`, use the actual package and executable names throughout. Registry credentials download the package; they are not `ANPA_TOKEN`. If you only have a `.tgz`, [install the artifact](#2-upload-verify-and-install) without publishing to npm.

2. **Try it locally:** run these commands in separate terminals. The service listens only on `127.0.0.1:9651` by default. The demo needs no database or token; it calls no model and stores no data. If the port is occupied, use `--port 19651` and set `ANPA_URL=http://127.0.0.1:19651` in the client terminal.

   ```bash
   # Terminal 1: leave the service running
   tidu-anpa serve
   ```

   ```bash
   # Terminal 2: select the local service explicitly
   export ANPA_URL=http://127.0.0.1:9651
   tidu-anpa native connect
   tidu-anpa native demo
   ```

   The demo should report `passed: true` and `persisted: false`. Press `Ctrl+C` in the server terminal when finished.

3. **Connect to an existing team service:** skip the local server. Inject the member's `ANPA_TOKEN` using your secret manager and run in the same terminal:

   ```bash
   export ANPA_URL=https://anpa.example.com
   tidu-anpa native connect
   tidu-anpa native shared-index
   ```

   Replace the example with the team's ANPA HTTPS origin. Skip `export` if the private package already presets the correct origin and no `ANPA_URL` overrides it. `connect` checks reachability. `shared-index` verifies that the member can read the shared plan index. If the index is empty, check whether plans have been published. Next, [connect and verify your workspace](#connect-a-workspace).

<a id="remote-artifact"></a>
## B. Build locally and deploy remotely

This example uses a POSIX build machine, a Linux server, and MySQL. The build machine needs Node.js 22.14 or later, npm, and access to build dependencies. The server needs Node.js 22.14 or later, npm, a deployment account, MySQL connectivity, and an HTTPS reverse proxy on the same server. It does not need source code or TypeScript. Select the source revision and HTTPS domain before packaging.

### 1. Build the `.tgz` locally

Run from the repository root. Once build dependencies are installed, npm creates the `.tgz` directly without Docker or a database. Clients set `ANPA_URL` to configure the remote origin for the standard package.

```bash
npm install --no-package-lock
OUTPUT_DIR="$(mktemp -d /tmp/tidu-anpa-artifacts.XXXXXX)"
npm pack --workspace @skillnull/tidu-anpa --pack-destination "$OUTPUT_DIR"
cd "$OUTPUT_DIR"
shasum -a 256 ./*.tgz > SHA256SUMS
cat SHA256SUMS
```

**Optional: distribute a branded private archive.** Replace the `npm pack` step with the following command from the repository root, then generate the checksum as shown above. It creates `company-anpa-<version>.tgz`. The package, CLI, Skill, API service identifier, and MCP server name all use `company-anpa`. Substitute your HTTPS service origin. The artifact is marked private for installation from the archive and npm blocks publishing it. Keep tokens and database passwords out of the archive.

```bash
npm run pack:anpa:internal -- --native \
  --command company-anpa \
  --url https://anpa.example.com \
  --output "$OUTPUT_DIR"
```

For distribution through your private npm registry, add both `--scope @company --registry https://npm.example.com/` to build `@company/company-anpa` for verification.

<a id="artifact-install"></a>
### 2. Upload, verify, and install

Distribute the private package directly or through your team's private npm publishing process. New MCP registrations use the custom name. Check existing registrations for the actual executable path. Use the new package name when upgrading an installed client. If the previous package owns the same executable name, uninstall it from that npm prefix before installing the new package. Update clients before switching the branded service so `native connect`, `demo`, and `ready` can recognize the new identifier. Pass `--cache off` to disable the diagnostic cache by default. The legacy team workflow uses `--project`, which cannot be combined with `--native`.

Run from the artifact directory and substitute your SSH host. For production, verify the expected SHA-256 through a trusted channel separate from the artifact transfer.

```bash
scp ./*.tgz SHA256SUMS deploy@anpa.example.com:~/
```

On the server, substitute the full archive filename before running the commands. Install into the dedicated service account's user-level npm prefix. The service manager must be able to find the same Node and CLI on its `PATH`.

```bash
cd "$HOME"
sha256sum -c SHA256SUMS
ARTIFACT='replace-with-actual-filename.tgz'
npm install -g --offline --ignore-scripts --omit=optional "./$ARTIFACT"
tidu-anpa --help
```

The MySQL driver is bundled. The offline command omits the optional SQL Server dependency.

<a id="server-startup"></a>
### 3. Initialize the database and start the services

1. Provision a dedicated MySQL 8.4/InnoDB database with a name starting with `anpa_`. Inject `ANPA_MYSQL_URL` through your secret manager. Use a separate database account for migrations and use runtime credentials for the API and worker. For TCP, use verified TLS with `ANPA_MYSQL_CA` for a private CA; for a same-host Unix socket, use `ANPA_MYSQL_SOCKET`.
2. Outside the checkout, create an identity file readable only by the service account and pass its absolute path as `ANPA_IDENTITIES_FILE`. Keys are hexadecimal SHA-256 digests of high-entropy member tokens, not plaintext tokens. Issue separate credentials for different roles.

   ```json
   {"<token-SHA-256-digest>": {"tenant": "example", "user": "member-01", "role": "owner"}}
   ```

   When MySQL or SQL Server is configured, plans, tool versions, team desktop contracts, built-in accounts, grants, and call analytics use the same database. A fresh team installation needs no SQLite paths. Lightweight deployments without a relational database can enable their SQLite stores through `ANPA_ACCOUNTS_FILE` and `ANPA_ANALYTICS_FILE`.

   Give the initial administrator a separate username and token digest with `"role":"admin"` in the identity file. Changing this administrator requires an edit and restart. Existing `owner` credentials still work.

   For automatic registration by a team installer, set `ANPA_REGISTRATION_TENANT=example` on the API. Restrict registration to a trusted network and rate-limit it at the gateway. Any client with access to that endpoint can create an ordinary member in this tenant. Removing the variable closes registration while existing accounts keep working. All API processes must share the same account database. Keep shared member and administrator tokens out of installers.

3. Migrate first, then run the API and worker as separate processes. Use a service manager for production. After the API starts, it reviews pending candidates automatically by default. A newly queued candidate is processed immediately, and empty queues are checked again every 15 seconds. Set `ANPA_AUTO_REVIEW=off` to stop the in-service loop. Configure an independent verifier separately if you need independent replay; see [Automatic acceptance by a Personal Agent](ANPA-EVOLUTION.EN.md#automatic-acceptance-by-a-personal-agent). The worker is not the verifier. Review standards are in [Automatic review](ANPA-EVOLUTION.EN.md#automatic-review).

   ```bash
   tidu-anpa native migrate
   tidu-anpa serve --port 9651
   # Separate process
   tidu-anpa native work
   ```

4. On the server, first check `curl -fsS http://127.0.0.1:9651/v1/anpa/health`. Configure the same-host HTTPS reverse proxy to forward `/v1/anpa/` without rewriting the path and to preserve `Authorization`. Restrict network access, request rate, and concurrency. Do not expose port `9651` or the database port directly, and do not log authorization headers or request bodies.

#### Linux: Supervise the API and worker with systemd

1. Run the services under a dedicated `anpa` system account. Confirm it can execute Node.js and the installed `tidu-anpa`. Replace the example `/opt/anpa/bin/tidu-anpa` with the actual npm install path. If Node.js is outside the default search path, add its `bin` directory to `Environment=PATH=...` in the unit.
2. After migration succeeds, provision `/etc/anpa/api.env` and `/etc/anpa/worker.env` through your secret manager or administrator. Keep them root-owned with mode `0600`. Each file needs its own `ANPA_MYSQL_URL` and the applicable CA or socket settings. The API file also needs `ANPA_IDENTITIES_FILE` pointing to a file readable by `anpa`. Do not put migration credentials or verifier tokens in either file.
3. Save the unit below as `/etc/systemd/system/anpa-api.service`. Copy it to `anpa-worker.service`, change `Description` to `Tidu ANPA Worker`, `EnvironmentFile` to `/etc/anpa/worker.env`, and `ExecStart` to `/opt/anpa/bin/tidu-anpa native work`. If you started the API or worker manually for this deployment, stop those processes first to avoid port conflicts or duplicate workers.

   ```ini
   [Unit]
   Description=Tidu ANPA API
   After=network.target

   [Service]
   User=anpa
   EnvironmentFile=/etc/anpa/api.env
   ExecStart=/opt/anpa/bin/tidu-anpa serve --port 9651
   Restart=on-failure
   RestartSec=5s
   NoNewPrivileges=true

   [Install]
   WantedBy=multi-user.target
   ```

4. Validate the unit files and enable both services. When both are running, verify authentication, plan retrieval, and feedback from a workstation.

   ```bash
   sudo systemd-analyze verify /etc/systemd/system/anpa-{api,worker}.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now anpa-api.service anpa-worker.service
   systemctl is-active anpa-api.service anpa-worker.service
   curl -fsS http://127.0.0.1:9651/v1/anpa/health
   ```

   If startup fails, inspect `sudo journalctl -u anpa-api -u anpa-worker -n 50 --no-pager` and redact logs before sharing them. These units start and restart the services; they do not run database migrations or install npm updates.

### 4. Verify from the client

Install the same archive or the same published npm version. With a standard package, set `ANPA_URL=https://anpa.example.com`. With a private package containing the correct origin, this is optional. Inject `ANPA_TOKEN` through the secret manager and run:

```bash
tidu-anpa native entry
tidu-anpa native connect
tidu-anpa native network-entry
tidu-anpa native shared-index
tidu-anpa native prepare sample compatibility
```

Replace `sample compatibility` with a published project and task. `connect` checks reachability. `shared-index` reads the shared plan index for the member's tenant. A non-null version from `prepare` confirms that the client obtained a usable plan. For `401`, check the token, identity file, and proxy forwarding. For `403`, check the role. For a missing version, check the project, task, and publication state.

## Remote control for Docker deployments

Enable this on demand for Docker on the same host. Run the following entry point under a separate host service manager so it remains available when the ANPA container stops. Substitute the Node.js binary, package path, tenant, and container name for the deployment.

```bash
ANPA_IDENTITIES_FILE=/srv/anpa/identities.json \
  /usr/bin/node /opt/anpa/node_modules/@skillnull/tidu-anpa/dist/native/service-control-server.js \
  --tenant example --container anpa --port 9653
```

The controller needs read access to the identity file and access to the local Docker socket. Forward `/v1/anpa/service/` from the existing restricted HTTPS gateway to `127.0.0.1:9653`, preserving source restrictions, rate limiting, and Authorization. Allow at least 70 seconds for the proxy to read a control response. The controller binds only to loopback and reads the identity file on every request to check for an administrator configured for the control tenant. Host administrators can still operate the container directly with Docker.

## Upgrade and verify existing data

1. **Capture a baseline.** Record the original package version, database and file locations, an active CodePlan version, and a tool version pinned by a workflow. If call collection is enabled, record a historical window visible to a maintainer. Rehearse the upgrade and recovery in staging using a copy of the backup.
2. **Quiesce writers and back up.** Pause incoming writes and tool registration, then drain in-flight work. For instances that support `analytics calls`, query each instance directly until `bufferedInThisProcess` is absent for the affected tenants. Gracefully stop the API, learning worker, standalone `native verify-queue`, and maintenance jobs, including every older process sharing the analytics SQLite file. An older process may still prune history under its earlier rules. After all processes exit, back up the stores configured for this deployment in the same write-free window.

   | Data | Consistent backup |
   | --- | --- |
   | CodePlans, candidates, release history, and task details | Take a restorable, consistent backup of the configured MySQL or SQL Server database. Retain referenced objects, attachments, and archives according to the deployment. |
   | Shared tool versions | Include records in the database backup. Preserve trusted staging records, executables, and deployment settings for pinned versions. Without a database, back up all of `ANPA_TOOL_LIBRARY_DIR`. |
   | Private tool candidates and desktop capabilities | Protect `ANPA_TOOL_CANDIDATES_DIR` and any configured `ANPA_DESKTOP_POLICY_FILE`. Verify ownership, file permissions, and current app grants on restore. |
   | Team capability catalog | Include records in the database backup. Back up `ANPA_CAPABILITY_CATALOG_DIR` separately in file mode or before migration. Verify reviews, releases, and retirements after restoring. |
   | Call analytics | The relational database backup includes calls in unified deployments. On upgrade from SQLite, use `.backup` to create a separate snapshot. For file-level backups, stop all writers and keep any uncheckpointed WAL with the main file. |
   | Built-in accounts and permissions | The unified database backup includes accounts and grants. On upgrade from SQLite, back up `ANPA_ACCOUNTS_FILE` separately and protect the separate `ANPA_IDENTITIES_FILE`. After a restore, verify usernames and roles, including grants revoked after the backup. |

3. **Upgrade the configured services.** Keep the database and tool directory. Run `tidu-anpa native migrate` from the target package to update the schema, then start the API, learning worker, and verifier from that package. If the existing `anpa_call_metrics` table lacks millisecond timestamps, the migration identity or database administrator adds a nullable `last_call_at BIGINT` column. The API and worker keep their existing runtime permissions. When upgrading from SQLite, point `ANPA_ACCOUNTS_FILE` and `ANPA_ANALYTICS_FILE` at the preserved legacy stores before the first API startup. The API imports each store once using its runtime identity and then reads and writes the relational database. Fresh installations omit both paths. Verify usernames, roles, token continuity, and call totals. Rehearse unsupported formats with a backup copy and keep the original SQLite snapshots for rollback.

   **Switching from file catalogs.** Once the database is enabled, the service cannot use old files as live grants. Before resuming writes, a maintainer checks each tenant.

   - Review each tool, version, and member grant that should remain active. `ANPA_TOOL_LIBRARY_DIR` serves only as trusted staging. Run `tidu-anpa native tool-publish <id> <version>` for each approved version. Keep revoked versions unpublished.
   - Set `ANPA_CAPABILITY_CATALOG_DIR` to the existing team directory. Run `tidu-anpa native capability-import` once before creating new desktop records for the tenant. Check the imported count, reviews, releases, and retirements. If the database already contains records for this tenant, the import stops without merging or overwriting them. As a member, inspect `native network-entry` and `native capability-index` and confirm retired actions remain absent.

4. **Verify pre-upgrade records.** Use the actual existing project and tool versions in the following commands. `prepare` should return the existing shared plan version. Online resolution and a new index export should both find an older tool version that is still authorized. Run the applicable analytics commands with an updated client and maintainer credentials.

   ```sh
   tidu-anpa native prepare --shared sample compatibility
   tidu-anpa native tool-resolve report-summary 1.2.3
   tidu-anpa native tool-index upgrade-check-tools.anpa
   tidu-anpa native tool-resolve report-summary 1.2.3 upgrade-check-tools.anpa
   tidu-anpa native analytics storage
   tidu-anpa native analytics calls
   tidu-anpa native analytics tasks
   ```

   Choose an unused index output path, and follow `next` if the selected page lacks the tool. Run the original workflow with the same client and input and check the result. After upgrading or importing call analytics, use `through` in `analytics calls` to check retained pre-upgrade dates, and `before` in `analytics tasks` to check daily summaries. Migration preserves existing data. During normal operation, call and daily task analytics cover the latest 90 UTC calendar days, including today. Background maintenance removes expired statistics in batches. Task details also default to 90 days and can be configured with `ANPA_TASK_RETENTION_DAYS`. Retain the pre-upgrade backup if you need older records. To recover records an earlier version or configuration removed, use a backup that still contains them. [Shared tool library](./ANPA-EVOLUTION.EN.md#shared-tool-library) · [ANPA analytics](./ANPA-EVOLUTION.EN.md#anpa-analytics)
5. **Roll back with compatible data.** Back up the upgraded stores first. In an isolated instance, check whether the previous artifact can read the upgraded snapshot and preserve writes made after the upgrade. If the previous artifact cannot read it, restore the compatible pre-upgrade backup. That backup contains data through its snapshot time. If the upgraded service accepted writes, retain both snapshots and reconcile the new records or keep them accessible before switching traffic. Verify the original entry points with the previous artifact. Set `ANPA_TASK_RETENTION_DAYS` explicitly on the previous version when its shorter default would prune restored task details.

This rehearsal used `v2.0.0-rc.2` to generate test data in an isolated environment. On both databases, checks covered repeated migration, execution of the original workflow, restoration of the pre-upgrade backup, and rollback to the previous artifact using a backup that included new releases and task records written after the upgrade. The previous artifact ran with an explicit task-detail retention setting so the 45-day-old records could be checked.

| Database | Backup and verification |
| --- | --- |
| MySQL 8.4.13 | Consistent logical backup. Dumps taken before and after migration matched byte for byte. The previous artifact executed the original workflow after restoring each backup separately. |
| SQL Server 2022 Developer (16.0.4335.5) | Native backup and restore used checksums, and `DBCC CHECKDB` passed after restore. The previous artifact read the corresponding releases, task details, and daily summaries and executed the workflow. The x86-64 container ran under emulation on ARM64. See [Microsoft's supported container platforms](https://learn.microsoft.com/en-us/sql/linux/install-upgrade/quickstart-install-docker?view=sql-server-ver16) for production support. |

## Register the DSH desktop plugin

Hosts that support [MCP desktop tools](./ANPA-API.EN.md#mcp-desktop-tools) can register a stdio or same-machine HTTP provider directly. DSH hosts that allow Cordis plugins can also opt in separately.

1. Run `tidu-anpa native mcp --http --desktop` on the target Mac. Use a regular JSON file owned by the current user with mode `0600`. Include only `url` for the local address returned by the bridge and `token` for its dedicated MCP credential.
2. Place `dist/native/desktop/dsh.js` and `dist/native/desktop/mcp-tools.js` from the same version in one ESM directory the host is authorized to read. Add this entry to the approved Cordis configuration, substitute the actual paths, reload, and [verify the call in a new conversation](./ANPA-EVOLUTION.EN.md#learn-from-a-desktop-demonstration).

```yaml
- id: anpa-desktop
  name: '<plugin directory>/dsh.js'
  config:
    connectionFile: '<absolute path to the connection file>'
```

<a id="host-setup"></a>
## Connect a workspace

Already have a team service? Follow the [workstation setup guide](ANPA-LOCAL-ONBOARDING.EN.md) to install the client, configure the service origin and token, enable the host, and verify a real task.

Run these commands from your project directory on macOS or Linux. Replace `sample compatibility` with your team's published project and task type. Check that you can retrieve the plan, then preview host integration:

```bash
tidu-anpa native prepare sample compatibility
tidu-anpa native install sample compatibility --preview
tidu-anpa native install sample compatibility
```

- **Confirm and enable:** Proceed after `prepare` returns a non-null `version`. The installer finds only built-in supported CLIs on `PATH` and skips existing configurations. Enter `y`, complete any host trust step, then launch your original CLI from the same directory. The host process needs to inherit `ANPA_TOKEN`. If it cannot, add `--save-token` to both install commands to store the service-bound token in a local private profile, not in the project.
- **To submit verification results, include the verifier from the preview onward:** Append `--verify /absolute/path/verify.json` to both install commands, using a trusted configuration from your team. Its `project` and `task` must match the installation arguments. Structured evidence is sent only when sharing is authorized and `"report": "shared"` is set. Do not install without a verifier first and expect a second install to overwrite the existing setup.
- **Verify from your original CLI:** Start a matching task and check plan retrieval and any supported host authorization prompt. After normal completion, check that the independent verifier produced evidence and that the team service received it. A passing `native demo` does not verify this workflow. Some hosts do not display a terminal authorization prompt. Custom agents integrate ANPA through their own task lifecycle. See [native hooks, generic CLI integration, and custom agents](ANPA-EVOLUTION.EN.md#connect-a-host).
