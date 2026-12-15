# Connect your workstation to a remote Tidu ANPA service

[简体中文](./ANPA-LOCAL-ONBOARDING.md) · [Install and deploy](./ANPA-INSTALL.EN.md)

**ANPA runs on the server. Neither option requires a local Tidu installation (`@skillnull/tidu`), `tidu setup`, or a local database.**

| Option | What you need locally | How it works |
| --- | --- | --- |
| [1. Install the ANPA integration package](#option-1-install-the-anpa-integration-package-and-enable-native-hooks) | Node.js, npm, your existing agent CLI, and `@skillnull/tidu-anpa` or your team's private package | Set the service origin and member token, then confirm workspace integration once to enable native hooks |
| [2. Install no Tidu or ANPA packages locally](#option-2-use-remote-mcp-cli-or-api-without-installing-a-local-package) | An existing HTTP MCP-capable agent and SSH, or a custom agent with an HTTPS integration | Connect to server-hosted MCP through an SSH tunnel, use the server CLI over SSH, or call the API directly |

<a id="local-package"></a>
## Option 1: Install the ANPA integration package and enable native hooks

### 1. Get connection details from your administrator

| What you need | Example or detail to check |
| --- | --- |
| ANPA service origin | `https://anpa.example.com`, without `/v1/anpa`. Connect to the VPN or office network if required. |
| Client package | Registry, package name, and approved version; or a client `.tgz` and its SHA-256 digest from a trusted channel. |
| ANPA member token | Injected as `ANPA_TOKEN` through your team's secret manager. It is not an npm credential or a model API key. |
| Project and task type | For example, `sample` / `compatibility`. A published plan must be readable in your tenant. |
| Verification feedback (optional) | An approved verifier executable, its configuration, and a test task. The service needs a verifier identity and permissions for that scope. |

For administrators: if the service is not running yet, install the approved npm package on the server or [upload and install the artifact](./ANPA-INSTALL.EN.md#2-upload-verify-and-install). Then [initialize the database and start the service](./ANPA-INSTALL.EN.md#3-initialize-the-database-and-start-the-services) with HTTPS access. Publishing a package to npm does not create a team service.

### 2. Install the client locally (choose one)

Run `node --version` and `npm --version` and confirm Node.js is at least 22.14. Use the version your administrator approved for the server.

**Option A: Install from npm.** Authenticate to the private registry as directed by your team. Replace the example package name, version, and registry. For public npm, use `@skillnull/tidu-anpa` with the approved version and the [official npm registry](https://registry.npmjs.org/).

```bash
npm install -g @company/tidu-anpa@1.2.3 --registry https://npm.example.com/
```

**Option B: Install from a `.tgz`.** Download the client artifact, change to its directory, and replace the example filename. Compare the digest with the one from a trusted channel before installing.

```bash
ARTIFACT='./company-tidu-anpa-1.2.3.tgz'
shasum -a 256 "$ARTIFACT"
# On Linux, use sha256sum "$ARTIFACT" if shasum is not available.
# Install only after the digest matches:
npm install -g --offline --ignore-scripts --omit=optional "$ARTIFACT"
```

After either installation, run `command -v tidu-anpa` and `tidu-anpa --help`. If the team renamed the command at packaging time, use that name throughout. If it cannot be found, check the Node environment in this terminal and confirm the `bin` directory under `npm prefix -g` is on `PATH`.

Run `tidu-anpa native entry` to inspect the bundled `entry.anpa` offline. To export a copy, run `tidu-anpa native entry entry.anpa` in the directory where you want the file.

### 3. Connect and confirm that you can retrieve a plan

Change to the actual project directory and replace the example values. Use the team's secret manager to inject `ANPA_TOKEN` into this terminal or process. Do not put the real token in shell history, project files, or the npm package.

```bash
cd "$HOME/work/sample"
export ANPA_URL='https://anpa.example.com'
ANPA_PROJECT='sample'
ANPA_TASK='compatibility'

tidu-anpa native connect
tidu-anpa native shared-index
tidu-anpa native prepare --shared "$ANPA_PROJECT" "$ANPA_TASK"
```

`ANPA_PROJECT` and `ANPA_TASK` are shell variables used here to pass arguments. Omit `export` if the private package presets the correct origin and no existing `ANPA_URL` overrides it. `connect` checks reachability, and `shared-index` checks member authentication and lists visible shared plans. A non-null `version` and `plan` from `prepare --shared` confirm retrieval. If you exported `entry.anpa`, you can also run `tidu-anpa native resolve entry.anpa "$ANPA_PROJECT" "$ANPA_TASK"` to retrieve the plan online using the same origin and member token.

To use the library independently, keep the same `ANPA_URL` and member credential, then run `tidu-anpa native tool-list`. Use `tidu-anpa native tool-index tools.anpa` to export the current page and inspect a pinned contract locally. [Tool discovery, index, and invocation](./ANPA-EVOLUTION.EN.md#use-the-cli-and-standalone-index)

### 4. Enable native integration in the project (choose one)

Choose one command pair in the same terminal and project directory. `--preview` does not change settings. Check the service origin, hosts, destination files, first-run trust requirements, and verification policy. Then run the second command and enter `y` to confirm. The intended host should show `written`. The installer skips rather than overwrites existing configurations.

**Retrieve plans without sending verification feedback:**

```bash
tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK" --preview
tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK"
```

**Retrieve plans and send verification feedback:** Include the team's verifier at first installation. Do not run the basic setup first and expect a second install to overwrite it.

```bash
VERIFY_FILE="$HOME/.config/company-anpa/verify.json"
tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK" --verify "$VERIFY_FILE" --preview
tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK" --verify "$VERIFY_FILE"
```

Set `VERIFY_FILE` to the actual absolute path. Its `project` and `task` must match. The `executable` must be an independent, trusted program that checks actual delivery evidence. Structured results are sent only when the team authorizes sharing and the file sets `"report": "shared"`. Do not use a verifier generated by the repository or model for the task it is meant to check. See [verifier inputs, outputs, and permissions](./ANPA-EVOLUTION.EN.md#native-cli-hooks).

Example configuration (replace the values with those supplied by your team; the JSON does not implement verification):

```json
{
  "project": "sample",
  "task": "compatibility",
  "executable": "/absolute/path/to/approved-verifier",
  "report": "shared"
}
```

**How does the host get the token?** By default, it inherits `ANPA_TOKEN` from its launch environment. If you need to launch from other terminals without injecting it each time, and the team allows local storage, add `--save-token` to both commands of your chosen pair. Installation saves the injected token in a private, service-bound profile outside the workspace.

### 5. Verify from your original CLI

1. **Launch the host.** Start your original CLI from the project directory without `native run`. Complete any workspace trust step specified by the preview or host. The installer detects only built-in supported CLIs on `PATH`. For a custom client, follow the [host integration guide](./ANPA-EVOLUTION.EN.md#connect-a-host).
2. **Confirm the host received the plan.** Use your team's test task and check that the native hook fired and the expected plan version reached the host. A successful manual `prepare` is not enough. For Cursor, start a new session because plans load at session start.
3. **Check the authorization display.** Hosts with message support display ANPA authorization status without granting host tool permissions. If the preview shows `authorizationDisplay: not_supported`, as with the Cursor native entry point, do not treat the missing terminal message as a plan retrieval failure or count the display check as passed.
4. **Check verification and feedback.** If enabled, let the task finish normally and check the verifier's evidence reference and the service receipt. `feedback: recorded` confirms the service received evidence, not that the outcome is `passed`. `queued` means delivery is pending. If the host does not display a receipt, ask your administrator to confirm the server record by project, task, and evidence reference.

| Symptom | What to check first |
| --- | --- |
| `connect` fails | VPN, hostname, certificate trust, and the `/v1/anpa/` reverse proxy. Do not disable TLS verification. |
| `shared-index` or `prepare` returns `401` / `403` | Token injection, forwarded authorization headers, tenant, and role. |
| `prepare --shared` returns `version: null` | Project and task type, publication status, and whether the member can read the plan. |
| Host is missing or has an existing configuration | Run `tidu-anpa native detect` and check the executable is on `PATH`. Ask an administrator to review a merge or migration rather than overwriting existing settings. |
| Verification evidence never arrives | Check normal session completion, verifier scope, valid evidence, and consent to share. The host exiting does not mean verification passed. |

<a id="no-local-package"></a>
## Option 2: Use remote MCP, CLI, or API without installing a local package

### A. Connect your existing agent to server-hosted HTTP MCP (recommended)

**Server administrator:** Confirm the ANPA API is running. Inject `ANPA_TOKEN` (the member's backend credential) and a separate, newly generated `ANPA_MCP_TOKEN` into the bridge process on the server. Keep the process running. Use a separate bridge and port for each member rather than sharing one backend identity. Generate the bridge token with `openssl rand -hex 32`, deliver it securely to the member, and keep the backend token on the server.

```bash
# Run on the server. Change the API origin if it is not on the default local port.
export ANPA_URL='http://127.0.0.1:9651'
tidu-anpa native mcp --http --port 37831
```

The process prints `http://127.0.0.1:37831/mcp`. The bridge listens only on loopback; it is not a public MCP gateway. Do not expose it publicly or try to bypass its request checks.

Members who need the tool library can ask the administrator to add `--tools` to the same bridge command. After connecting, call `anpa_tool_list` to check member visibility. Clients that connect directly over HTTPS can use the member's same tool access. [MCP and HTTP tool interface](./ANPA-EVOLUTION.EN.md#connect-through-mcp-or-call-the-http-api)

**Workstation user:** Confirm that your administrator allows SSH port forwarding. Replace the example hostname and user with your authorized SSH destination, then leave this terminal running:

```bash
ssh -N -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:37831:127.0.0.1:37831 member@anpa-ssh.example.com
```

Use the same local and server MCP port because the bridge checks that the request's `Host` matches its listening port. If the local port is taken, ask for a different bridge port and update the command and URL together.

Add a server to your existing agent's MCP settings. Field names may vary by host:

| Field | Value |
| --- | --- |
| Name | `tidu-anpa` |
| Transport | `Streamable HTTP`, not SSE or stdio |
| URL | `http://127.0.0.1:37831/mcp` |
| Header | `Authorization: Bearer <ANPA_MCP_TOKEN supplied by your administrator>`; store it in the host's private credential settings, not the repository |

Confirm the host lists `anpa_prepare`. Call it with the team's project and task type and check the returned `version` and `plan`. After completion, call `anpa_finish` only with explicit authorization and independent verification evidence. Use the returned `sharedBaseline` for the scope, `revision`, and `version`, and supply `evidenceRef` and sharing consent as described in the [feedback contract](./ANPA-EVOLUTION.EN.md). **Registering an MCP server does not install native hooks.** The host or workflow decides when to call the tools; the server bridge does not take over local files or grant local tool permissions.

### B. Use the server CLI or call the HTTPS API from a custom agent

- **Remote CLI:** Run `ssh member@anpa-ssh.example.com` from your workstation. Once your team has configured the remote shell's service URL and member token, run `tidu-anpa native shared-index` and `tidu-anpa native prepare --shared sample compatibility` on the server. The commands and file paths are remote. This does not inject plans into a local agent.
- **Custom agent:** Use your existing HTTPS client and member token to discover shared plans with `POST /v1/anpa/shared-index`. At task start, call `POST /v1/anpa/sync` and retain `prepared` for the task. At completion, call `POST /v1/anpa/feedback` when authorized. The agent handles lifecycle calls and verification. See [host integration](./ANPA-EVOLUTION.EN.md#connect-a-host).
