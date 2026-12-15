<div align="center">
  <h1>AI-Tidu9</h1>
  <p>
    <a href="https://github.com/skillnull/AI-Tidu9/actions/workflows/quality.yml"><img alt="quality" src="https://github.com/skillnull/AI-Tidu9/actions/workflows/quality.yml/badge.svg"></a>
    <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.14-3c873a">
    <a href="../LICENSE"><img alt="license" src="https://img.shields.io/badge/license-AGPL--3.0--only-2563eb"></a>
    <a href="../README.md"><img alt="Switch language: 简体中文" src="https://img.shields.io/badge/Switch%20language-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-2563eb?style=flat"></a>
  </p>
</div>

<div align="center">
  <table align="center" style="display: table; width: auto; max-width: 100%; margin-inline: auto;">
    <thead>
      <tr><th scope="col">Agent</th><th scope="col">Overview</th><th scope="col">Start here</th></tr>
    </thead>
    <tbody>
      <tr>
        <th scope="row"><a href="#tidu-anpa">Tidu ANPA</a></th>
        <td><strong>Self-Learning, Self-Evolving Enterprise Agent</strong><br>
          Learns from real work and builds <strong>business capabilities your company can reuse across models</strong>, reducing repeated inference and rework.</td>
        <td><a href="#install-and-deploy-tidu-anpa">Install and deploy</a> · <a href="./ANPA-LOCAL-ONBOARDING.EN.md">Connect a workstation</a> · <a href="./ANPA-EVOLUTION.EN.md#shared-tool-library">Shared tool library</a></td>
      </tr>
      <tr>
        <th scope="row"><a href="#tidu">Tidu</a></th>
        <td><strong>Task Orchestration and Delivery Agent</strong><br>
          Routes tasks to the right models and tools, enforces permissions, and <strong>verifies outcomes against acceptance criteria</strong>.</td>
        <td><a href="./TIDU.EN.md">Install and use</a> · <a href="./REMOTE-DEPLOYMENT.EN.md">Deploy remotely</a></td>
      </tr>
    </tbody>
  </table>
</div>

---

## Tidu ANPA

Tidu ANPA (AI Native Personal Agent) learns from real tasks and turns verified business methods into CodePlans that work across models. Teams can reuse the same methods and acceptance criteria in validated scenarios, reducing repeated inference and rework. New verification evidence helps refine those methods over time, so the capability stays with the company rather than with one model or conversation.

1. **Learn from advanced models.** The Personal Agent turns proven applicability rules, steps, tool constraints, and acceptance criteria into a candidate **CodePlan**. It learns the method; it does not train the model or update its weights.
2. **Improve the company's capabilities through use.** Candidate plans reach the company's `.anpa` network only after independent verification and regression checks. Authorized feedback from real work informs the next update. A published version can be rolled back if a regression is confirmed.
3. **Use lower-cost models on validated work.** Give a lower-cost model a proven plan and check its output against the same acceptance criteria. The goal is comparable delivery for that specific workflow, with less repeated reasoning and rework. Some deterministic plans can run without any model call.
4. **Share tools across workflows.** The library stores versions by tenant and has its own paged `.anpa` index. Multiple CodePlans can pin the same tool version. Authorized clients can also call that tool directly through the CLI or MCP. [Shared tool library setup and usage](./ANPA-EVOLUTION.EN.md#shared-tool-library)
5. **Measure outcomes.** Maintainers can query successful, failed, and throttled calls, inspect tool and plan storage, and compare reported acceptance, duration, and known costs for the same task. [ANPA analytics and query interface](./ANPA-EVOLUTION.EN.md#anpa-analytics)

**Example:** An advanced model works out how to triage order exceptions. The Personal Agent captures the order of data checks, exception thresholds, and when human review is required. Once verified, a lower-cost model can follow the same process on routine cases. New cases outside its scope do not reuse the old plan. ANPA narrows the delivery gap within a specific workflow; it does not make the models equivalent in general.

[![ANPA capability map showing plan learning and regression checks, the independent tool library and .anpa index, analytics, and historical data upgrades](./assets/anpa-capability-map.en.png)](./assets/anpa-capability-map.en.svg)

<a id="getting-started"></a>
### Install and deploy Tidu ANPA

You need Node.js 22.14 or later and npm. After installing the CLI, [run a local trial](#2-run-a-local-trial-optional) or [connect to an existing team service](#3-use-a-codeplan-in-your-everyday-agent).

For an existing deployment, follow the upgrade guide to back up service data, update the binaries, and verify old workflows and records. [Upgrade and verify existing data](./ANPA-INSTALL.EN.md#upgrade-and-verify-existing-data)

<a id="anpa-npm-install"></a>
#### 1. Install the CLI

```bash
npm install -g @skillnull/tidu-anpa --registry https://registry.npmjs.org/
```

If your team provides a private package, follow the [private npm installation guide](./ANPA-NPM-ROLLOUT.EN.md).

#### 2. Run a local trial (optional)

Start the service in one terminal and leave it running:

```bash
tidu-anpa serve --port 9651
```

In a second terminal, check the connection and run the demo:

```bash
export ANPA_URL=http://127.0.0.1:9651
tidu-anpa native connect
tidu-anpa native demo
```

**`passed: true`** and `persisted: false` confirm the trial succeeded. The demo needs no database or token, calls no model, and does not connect an agent. Press `Ctrl+C` in the first terminal when done.

#### 3. Use a CodePlan in your everyday agent

1. **Connect to the team service and retrieve a plan.** Go to your project directory and replace the sample URL, project, and task type with the values from your administrator. Use your team's secret manager to inject the member token `ANPA_TOKEN` into the current shell.

   ```bash
   export ANPA_URL='https://anpa.example.com'
   ANPA_PROJECT='sample'
   ANPA_TASK='compatibility'
   tidu-anpa native connect
   tidu-anpa native prepare --shared "$ANPA_PROJECT" "$ANPA_TASK"
   ```

   Non-null `version` and `plan` fields confirm you retrieved a published plan.

2. **Enable workspace hooks.** Make sure your supported CLI is on `PATH`. If you need to report verification results, use the install commands with a verifier in the [workstation onboarding guide](./ANPA-LOCAL-ONBOARDING.EN.md) instead.

   ```bash
   tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK" --preview
   ```

   Review the hosts and target files shown in the preview, then run the install and enter `y` to confirm. The installer does not overwrite existing configuration.

   ```bash
   tidu-anpa native install "$ANPA_PROJECT" "$ANPA_TASK"
   ```

3. **Run a matching task.** Start your usual CLI (for example, `codex`) from the same terminal and project directory. Follow the host's prompts to trust the hooks you reviewed. Run the team's verification task and confirm the host hook retrieves the expected CodePlan version; running `prepare` alone does not verify host integration.

<a id="anpa-remote-artifact"></a>
#### Run your own ANPA service

1. **Prepare the server.** Install the same ANPA CLI. If the server cannot reach npm, use [offline artifact deployment](./ANPA-INSTALL.EN.md#b-build-locally-and-deploy-remotely). Provision MySQL 8.4 with a database name starting with `anpa_`, then configure the database connection and member identities as described in [server setup](./ANPA-INSTALL.EN.md#3-initialize-the-database-and-start-the-services).
2. **Initialize and start the service.** Run `tidu-anpa native migrate` first. Then run `tidu-anpa serve --port 9651` and `tidu-anpa native work` as separate processes. Serve `/v1/anpa/` to clients through an HTTPS reverse proxy on the same server.
3. **Publish the first plan.** Follow [CodePlan proposal, verification, and publication](./ANPA-EVOLUTION.EN.md#deploy-on-an-intranet-and-evolve-a-codeplan), issue member tokens, then [use the CodePlan in your everyday agent](#3-use-a-codeplan-in-your-everyday-agent).

[ANPA usage guide](./ANPA-EVOLUTION.EN.md)

---

<a id="workflow-platform"></a>

## Tidu

Tidu (`@skillnull/tidu`) is a task orchestration and delivery agent. Its runtime handles model routing, tool integration, and permissions. Its team workflow platform supports task assignment, evidence submission, and independent verification.

[![Tidu capability mind map covering model routing, inference, full tasks, team verification, and how it works](./assets/tidu-capability-map.en.png)](./assets/tidu-capability-map.en.svg)

### Tidu documentation

- [Tidu usage guide](./TIDU.EN.md): installation, first startup, model configuration, troubleshooting, and uninstall.
- [Tidu remote deployment](./REMOTE-DEPLOYMENT.EN.md): deploy the server runtime and configure enterprise access.
- [Team workflow platform](./TEAM-AGENT.EN.md): deploy `tidu-team-server` and configure member access and independent verification.

---

## Repository Development and Feedback

For repository-wide development, see [Local development](./LOCAL-DEVELOPMENT.EN.md).

When reporting an issue, identify whether it affects Tidu ANPA or Tidu and include reproduction steps and relevant output with sensitive information removed.

- [Report a bug or share product feedback](https://github.com/skillnull/AI-Tidu9/issues/new/choose)
- [Report a vulnerability privately](https://github.com/skillnull/AI-Tidu9/security/advisories/new)

Licensed under [GNU AGPL-3.0-only](../LICENSE). See the [trademark policy](./TRADEMARKS.EN.md) and [NOTICE](../NOTICE) for branding and attribution.
