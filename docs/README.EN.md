<div align="center">
  <h1>AI-Tidu9</h1>
  <p><strong>Tidu ANPA · Self-Learning, Self-Evolving Enterprise Agent</strong><br>
    Learns from real work and builds business capabilities your company can reuse across models, reducing repeated inference and rework.</p>
  <p><strong>Tidu · Task Orchestration and Delivery Agent</strong><br>
    Routes tasks to the right models and tools, enforces permissions, and verifies outcomes against acceptance criteria.</p>
  <p>
    <a href="https://github.com/skillnull/AI-Tidu9/actions/workflows/quality.yml"><img alt="quality" src="https://github.com/skillnull/AI-Tidu9/actions/workflows/quality.yml/badge.svg"></a>
    <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.14-3c873a">
    <a href="../LICENSE"><img alt="license" src="https://img.shields.io/badge/license-AGPL--3.0--only-2563eb"></a>
  </p>
  <p>
    <a href="#getting-started">Install Tidu ANPA</a> ·
    <a href="#tidu-anpa">Learning and reuse</a> ·
    <a href="./ANPA-LOCAL-ONBOARDING.EN.md">Connect your workstation</a> ·
    <a href="./ANPA-EVOLUTION.EN.md">ANPA guide</a> ·
    <a href="#tidu">Tidu orchestration</a> ·
    <a href="../README.md">简体中文</a>
  </p>
</div>

---

## Tidu ANPA

**Continuously Evolving AI Native x Personal Agent**

Tidu ANPA (AI Native Personal Agent) learns from real tasks and turns verified business methods into CodePlans that work across models. Teams can reuse the same methods and acceptance criteria in validated scenarios, reducing repeated inference and rework. New verification evidence helps refine those methods over time, so the capability stays with the company rather than with one model or conversation.

1. **Learn from advanced models.** The Personal Agent turns proven applicability rules, steps, tool constraints, and acceptance criteria into a candidate **CodePlan**. It learns the method; it does not train the model or update its weights.
2. **Improve the company's capabilities through use.** Candidate plans reach the company's `.anpa` network only after independent verification and regression checks. Authorized feedback from real work informs the next update. A published version can be rolled back if a regression is confirmed.
3. **Use lower-cost models on validated work.** Give a lower-cost model a proven plan and check its output against the same acceptance criteria. The goal is comparable delivery for that specific workflow, with less repeated reasoning and rework. Some deterministic plans can run without any model call.

**Example:** An advanced model works out how to triage order exceptions. The Personal Agent captures the order of data checks, exception thresholds, and when human review is required. Once verified, a lower-cost model can follow the same process on routine cases. New cases outside its scope do not reuse the old plan. ANPA narrows the delivery gap within a specific workflow; it does not make the models equivalent in general.

<a id="getting-started"></a>
### Install and deploy Tidu ANPA

Both paths require Node.js 22.14 or later and npm. Neither needs `@skillnull/tidu`. Choose the path that fits your setup.

| Installation outline | When to use it | Steps |
| --- | --- | --- |
| [Option 1: Install directly from npm](#anpa-npm-install) | A public or private npm package is available for a local trial or team setup | Install the CLI → Try it or connect → Enable workspace integration |
| [Option 2: Build locally and deploy remotely](#anpa-remote-artifact) | You need to run your own service, use a source build, or deploy to a server without access to public npm | Build the archive → Upload and verify → Initialize MySQL → Start the service → Verify from a client |

<a id="anpa-npm-install"></a>
#### Option 1: Install directly from npm

`npm install` installs the `tidu-anpa` command only. It does not start a service, change host settings, or submit verification results. No source checkout is needed.

1. **Choose your package source.** For public npm, use the commands below. For `E404`, check the registry, package name, and version. If no package is available, use option 2.

   ```bash
   npm view @skillnull/tidu-anpa dist-tags --registry https://registry.npmjs.org/
   npm install -g @skillnull/tidu-anpa --registry https://registry.npmjs.org/
   tidu-anpa --help
   ```

   For a private npm registry, configure authentication as directed by your team and install its approved **package name and version**. The package name, version, and domain below are examples. If the team renamed the command, use that name in place of `tidu-anpa` throughout.

   ```bash
   npm install -g @company/tidu-anpa@1.2.3 --registry https://npm.example.com/
   tidu-anpa --help
   ```

2. **Try it locally.** Run `tidu-anpa serve` in one terminal. In another, run:

   ```bash
   export ANPA_URL=http://127.0.0.1:9651
   tidu-anpa native connect
   tidu-anpa native demo
   ```

   `passed: true` and `persisted: false` confirm the synthetic check passed. The demo needs no database or team token, stores no data, and calls no model.

3. **For a team setup, skip the local trial and connect directly to the team service.** Set `ANPA_URL` to the team's ANPA HTTPS origin unless the private package already presets it correctly. Inject the member's `ANPA_TOKEN` through your secret manager, then run `tidu-anpa native connect` and `tidu-anpa native catalog` to check reachability and authentication, respectively. The npm registry is for downloading the package; its URL and credentials are separate from the ANPA service and member token.

<a id="anpa-remote-artifact"></a>
#### Option 2: Build locally and deploy remotely

1. **Build the archive.** Run from the source checkout root to create a `.tgz` and a SHA-256 checksum file:

   ```bash
   npm install --no-package-lock
   OUTPUT_DIR="$(mktemp -d /tmp/tidu-anpa-artifacts.XXXXXX)"
   npm pack --workspace @skillnull/tidu-anpa --pack-destination "$OUTPUT_DIR"
   (cd "$OUTPUT_DIR" && shasum -a 256 ./*.tgz > SHA256SUMS)
   ```

2. **Upload and install offline.** Transfer the `.tgz` and `SHA256SUMS` to the Linux server and verify the expected digest through a separate trusted channel. In the artifact directory, replace `ARTIFACT` with the actual filename before running:

   ```bash
   sha256sum -c SHA256SUMS
   ARTIFACT='replace-with-actual-filename.tgz'
   npm install -g --offline --ignore-scripts --omit=optional "./$ARTIFACT"
   tidu-anpa --help
   ```

3. **Initialize MySQL and start the services.** Provision a dedicated database with an `anpa_` prefix. Inject `ANPA_MYSQL_URL` from your secret manager and set `ANPA_IDENTITIES_FILE` for the API. Run `tidu-anpa native migrate`, then supervise `tidu-anpa serve --port 9651` and `tidu-anpa native work` as separate processes. Use a same-host HTTPS reverse proxy for `/v1/anpa/`; do not expose the loopback port directly.
4. **Verify from a client.** Install the same archive or published version. Set the HTTPS service origin and member token, then run `tidu-anpa native connect`, `tidu-anpa native catalog`, and `tidu-anpa native prepare sample compatibility`. Replace `sample compatibility` with a published project and task. A non-null version confirms the client obtained a plan. See the [remote deployment guide](./ANPA-INSTALL.EN.md#remote-artifact) for identity setup, private artifacts, and troubleshooting.

#### Connect your everyday CLI after installation

Run these commands from the project directory where you use your agent. Replace `sample compatibility` with a published project and task type from your team:

```bash
tidu-anpa native prepare sample compatibility
tidu-anpa native install sample compatibility --preview
tidu-anpa native install sample compatibility
```

A non-null `version` from `prepare` confirms plan retrieval. Check the preview for detected hosts, target files, and first-run trust requirements. Enter `y` once to install, then use your original CLI from that directory without `native run`. **To submit verification results, pass the team's independent verifier configuration with `--verify` to both install commands and explicitly enable evidence sharing.** See [workspace setup and verification](./ANPA-INSTALL.EN.md#host-setup) for host credentials, verification steps, and terminal authorization support.

### Tidu ANPA documentation

- [Install and deploy](./ANPA-INSTALL.EN.md): install directly from npm or build locally and deploy remotely.
- [Connect a private npm package to your ANPA server](./ANPA-NPM-ROLLOUT.EN.md): verify HTTPS reachability, install the private package, and check authentication, plan retrieval, and feedback through CLI and MCP.
- [Connect your workstation](./ANPA-LOCAL-ONBOARDING.EN.md): install the ANPA integration package for native hooks, or connect without a local package through remote MCP, SSH CLI, or HTTPS API.
- [Usage guide](./ANPA-EVOLUTION.EN.md): host integration and CodePlan learning, release, verification, and rollback.

<a id="workflow-platform"></a>
## Tidu

Tidu (`@skillnull/tidu`) is a task orchestration and delivery agent. Its runtime handles model routing, tool integration, and permissions. Its team workflow platform supports task assignment, evidence submission, and independent verification.

- [Tidu usage guide](./TIDU.EN.md): installation, first startup, model configuration, troubleshooting, and uninstall.
- [Tidu remote deployment](./REMOTE-DEPLOYMENT.EN.md): deploy the server runtime and configure enterprise access.
- [Team workflow platform](./TEAM-AGENT.EN.md): deploy `tidu-team-server` and configure member access and independent verification.

For repository-wide development, see [Local development](./LOCAL-DEVELOPMENT.EN.md).

## 🤝 Feedback

When reporting an issue, identify whether it affects Tidu ANPA or Tidu and include reproduction steps and relevant output with sensitive information removed.

- [Report a bug or share product feedback](https://github.com/skillnull/AI-Tidu9/issues/new/choose)
- [Report a vulnerability privately](https://github.com/skillnull/AI-Tidu9/security/advisories/new)

Licensed under [GNU AGPL-3.0-only](../LICENSE). See the [trademark policy](./TRADEMARKS.EN.md) and [NOTICE](../NOTICE) for branding and attribution.
