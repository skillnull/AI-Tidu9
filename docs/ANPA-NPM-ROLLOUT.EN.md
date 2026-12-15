# Tidu ANPA: Connect a private npm package to your ANPA server

[简体中文](./ANPA-NPM-ROLLOUT.md) · [Server deployment](./ANPA-INSTALL.EN.md) · [Workstation setup](./ANPA-LOCAL-ONBOARDING.EN.md)

**Private npm distributes the workstation package. The installed client connects directly to the ANPA server.** The npm registry does not proxy ANPA requests. Employees do not install `@skillnull/tidu`, run an ANPA server, or connect to the database. This works the same whether the server was installed from public npm or from an uploaded `.tgz`.

## The core approach: Ship the same program through private npm

1. **The administrator builds a private package.** Run [`pack:anpa:internal --native`](#private-npm-quick-start-reference) from the approved source revision corresponding to the public ANPA package. Use `--scope` for the company package scope, `--registry` for the registry, and `--url` for the deployed ANPA origin. This repackages the same CLI, MCP, host hooks, and skill. It does not require a custom client or npm forwarding layer. Do not include member tokens in the package.
2. **Employees install one package.** Run `npm install -g @company/tidu-anpa@1.1.2`, substituting the approved version. The service origin is preset; the company secret manager supplies `ANPA_TOKEN` to the employee or host process. Enable native integration in each workspace the first time and register MCP once where needed. Both entry points use the same package.
3. **After onboarding, day-to-day use requires no reconfiguration.** Employees keep using the original CLI or the configured MCP server. Supported hooks retrieve the plan at the relevant task or session event. Workspaces with an authorized independent verifier can return evidence automatically. For MCP, the host must invoke the tools; configuring MCP does not make every conversation trigger ANPA. New CodePlans take effect on the next lookup without reinstalling.

**Current limit:** The private and public packages have feature parity. A single `npm install` does not inject member credentials, configure CLI and MCP across all hosts, or update the program in the background. Both packages still require first-time onboarding; npm cannot substitute for host trust or permission confirmation.

| Address or credential | Example | Purpose |
| --- | --- | --- |
| Private npm registry and download credential | `https://npm.example.com/`, `NPM_TOKEN` | Download `@company/tidu-anpa`; no role in ANPA runtime authentication |
| ANPA service origin and member credential | `https://anpa.example.com`, `ANPA_TOKEN` | Retrieve plans and return approved verification evidence through CLI or MCP |

## 1. Server: Provide an HTTPS endpoint employees can reach

The administrator confirms that the API and worker are running, the reverse proxy passes through `/v1/anpa/` and `Authorization`, and the pilot member can read a published plan. Give employees the **ANPA HTTPS origin, member credential, project, and task type**. Do not give them database or administrator credentials. If the server is not deployed yet, follow the [server setup guide](./ANPA-INSTALL.EN.md#3-initialize-the-database-and-start-the-services).

Run this from an **employee workstation** on the company network or VPN, not from the server's loopback interface:

```bash
curl -fsS 'https://anpa.example.com/v1/anpa/health'
```

A successful health check confirms reachability. Once the service starts, `GET /v1/anpa/entry.anpa` downloads the generic entry file. Listing and retrieving shared plans still require member authentication.

For a tool library rollout, set `ANPA_TOOL_LIBRARY_DIR` on the API process and register tool versions for the pilot members. Employees use the same HTTPS origin and member credential. [Deploy the shared tool library](./ANPA-EVOLUTION.EN.md#start-the-service-and-register-a-tool)

## 2. Workstation: Install the private package and verify the connection

The examples use the default package name. If the build used `--command company-anpa`, install `@company/company-anpa` and use `company-anpa` in the setup commands.

Install the approved version using your company's read-only npm credentials; replace the example version with the published one. If the package was built with the correct `--url`, no separate address configuration is needed. For troubleshooting, set `ANPA_URL` explicitly; it overrides the packaged default. Enter the origin only, such as `https://anpa.example.com`, **without `/v1/anpa`**.

```bash
npm install -g @company/tidu-anpa@1.1.2 --registry https://npm.example.com/
command -v tidu-anpa
tidu-anpa native entry

# Only if the packaged origin is missing or you intend to override it:
# export ANPA_URL='https://anpa.example.com'
# Inject the member's ANPA_TOKEN into this terminal using your secret manager first.
tidu-anpa native connect
tidu-anpa native shared-index
tidu-anpa native prepare --shared sample compatibility
```

`native entry` reads the installed `entry.anpa` offline. `connect` checks reachability, and `shared-index` checks member authentication and lists visible shared plans. Replace `sample compatibility` with the project and task type supplied by the administrator. A non-null `version` and `plan` from `prepare --shared` confirm retrieval. If the index is empty or `version` is `null`, check tenant access, project, task type, and publication status.

## 3. Verify the original CLI and MCP separately

- **Original CLI:** In the target workspace run `tidu-anpa native install sample compatibility --preview`. Confirm `origin` is the server's HTTPS origin, then rerun without `--preview` and confirm. If shared feedback is required, add `--verify /absolute/path/verify.json` to **both commands**, using the team's approved independent verifier with `report` set to `shared`. Complete host trust, then launch the original CLI in the same workspace without `native run`. See the [verifier setup and native checks](./ANPA-LOCAL-ONBOARDING.EN.md).
- **Local MCP:** In the host's private MCP settings add a **stdio** server. Set its command to the absolute path from `command -v tidu-anpa` and its arguments to `native`, then `mcp`. The **process that launches the host** must have `ANPA_TOKEN`, and also `ANPA_URL` if the package does not preset it. Exporting variables in a different terminal does not update an already running host. After restart or reload, call `anpa_prepare` with `{"project":"sample","task":"compatibility"}`. This local process calls the same ANPA HTTPS API; the server does not need another MCP port. Native setup does not automatically register MCP in every host. See [HTTP-only host setup](./ANPA-EVOLUTION.EN.md#connect-via-http-mcp).
- **Pass criteria:** Run separate test tasks through CLI and MCP, confirm that both use the plan version from `prepare --shared`, and check that host permissions still apply. If feedback is required, check the independent verifier's evidence and the service receipt for CLI; for MCP, submit approved evidence via `anpa_finish` and confirm it was recorded. A queued result or a finished local task does not prove delivery.
- **Shared tools:** Use `tidu-anpa native tool-list` to check the member's visible versions. Add `--tools` to the MCP launch arguments and verify the same member's visibility with `anpa_tool_list`. For offline contract checks, run `tidu-anpa native tool-index tools.anpa`. [Standalone tool calls and indexes](./ANPA-EVOLUTION.EN.md#shared-tool-library)

| Where it fails | What to check first |
| --- | --- |
| `npm install` | Private registry, scope, version, and `NPM_TOKEN` |
| Health check or `native connect` | Company network or VPN, DNS, certificate trust, HTTPS proxy, and `ANPA_URL`; do not disable TLS verification |
| `shared-index` or `prepare` returns `401` / `403` | `ANPA_TOKEN` in the calling process, forwarding of the authorization header, and member tenant and permissions |
| Terminal retrieves a plan but the original CLI or MCP does not | Host trust, workspace, MCP command path, and credentials at host startup; check the origin in the setup preview rather than assuming a new terminal variable updates old hooks |

## Private npm quick-start reference

1. Reserve a scope such as `@company` on the organization's private registry. Grant write access to release CI and read-only access to employees and managed devices. If the organization has no registry, have the infrastructure team provision an HTTPS registry that supports npm. Add these lines to the **user-level** npm config (`npm config get userconfig` shows its path), or let CI generate a dedicated `NPM_CONFIG_USERCONFIG` file. `npm install -g` does not read a project `.npmrc`. Preserve existing settings and never commit credentials.

   ```ini
   @company:registry=https://npm.example.com/
   //npm.example.com/:_authToken=${NPM_TOKEN}
   ```

   Inject `NPM_TOKEN` from a secret manager; the publisher and employees use separate credentials. Employees also need a separate `ANPA_TOKEN` to access ANPA. If your registry requires another sign-in method or uses a path in its URL, follow its authentication instructions and scope credentials to that host and path. Distribute the private CA trust chain instead of disabling TLS verification.
2. Build from the approved revision that corresponds to the public package. Do not maintain a second edition with different capabilities. Preset the ANPA HTTPS origin, not the npm registry URL or any token. Run from the source root:

   ```bash
   npm install --no-package-lock
   OUTPUT_DIR="$(mktemp -d /tmp/anpa-internal.XXXXXX)"
   npm run pack:anpa:internal -- --native \
     --scope @company \
     --registry https://npm.example.com/ \
     --url https://anpa.example.com \
     --output "$OUTPUT_DIR"
   ```

3. The script builds the artifact for publication. Before publishing, use the first `tar` command to confirm that `tiduAnpaNative.url` in `package.json` matches the ANPA origin verified from the workstation in step 1. Also check the package name, version, `bin` entry, and file list. The artifact should contain the CLI, `package/dist/entry.anpa`, native host integration, and skill. Keep tokens and workspace config in the installation environment. Substitute the actual version and have an authorized administrator or release CI publish it to the **private** registry's `pilot` channel.

   ```bash
   REGISTRY='https://npm.example.com/'
   PACKAGE='@company/tidu-anpa'
   VERSION='1.1.2'
   ARTIFACT="$OUTPUT_DIR/company-tidu-anpa-$VERSION.tgz"
   tar -xOf "$ARTIFACT" package/package.json
   tar -tzf "$ARTIFACT"
   shasum -a 256 "$ARTIFACT"
   npm publish "$ARTIFACT" --registry "$REGISTRY" --access restricted --tag pilot
   npm view "$PACKAGE@pilot" name version dist.integrity --registry "$REGISTRY"
   ```

4. Use clean test accounts and separate install locations to install the public and private packages at the same **exact version**. Point both at the same test service and run the CLI and MCP checks in the next section. Do not install both in the same global npm prefix: they share the default `tidu-anpa` command. After the pilot passes, release CI can run `npm dist-tag add "$PACKAGE@$VERSION" stable --registry "$REGISTRY"`. Have endpoint management resolve and record the exact version behind `stable` before rolling it out in batches. Keep the previous approved version and acceptance records. If a regression occurs, stop rollout, reinstall the previous exact version in the original location, restart the hosts, and repeat the checks. Moving a tag does not downgrade a running installation.

## Comparison: Install the public workstation package

To test the public package, install the same version using a separate test account or global npm prefix. Set the same origin explicitly, inject the same pilot member credential, and repeat the checks in sections 2 and 3. Both packages provide the same CLI and MCP capabilities.

```bash
npm install -g @skillnull/tidu-anpa@1.1.2 --registry https://registry.npmjs.org/
export ANPA_URL='https://anpa.example.com'
```

## Dynamic updates: Plans and binaries are separate

| What changes | How it takes effect |
| --- | --- |
| CodePlan release or rollback | The next CLI or MCP plan lookup syncs the active version. In-flight tasks keep their pinned version. No npm reinstall is needed. |
| New shared tool version | Add a separate version record on the server. Existing workflows keep using their pinned records while authorized. |
| ANPA npm program | Release the same approved version publicly and privately. Upgrade in the original install location using managed software distribution, then restart long-running hosts or MCP processes. Registry tags do not update installed clients on their own. |
| Server program and database | Back up and run preflight checks in an upgrade window. Follow version-specific migration steps, restart managed processes, and verify health, authentication, plan retrieval, and feedback. Downgrading the package does not restore the database. |

The existing package does not have a host-changing `postinstall`, built-in server process provisioning, or a background binary updater. This reference can be used by release CI and software distribution, but an npm install, a workspace confirmation, and on-demand plan sync are not unattended deployment of every component.
