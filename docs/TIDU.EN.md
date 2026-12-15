# Tidu usage guide

[AI-Tidu9](./README.EN.md#tidu) · [简体中文](./TIDU.md)

Tidu (`@skillnull/tidu`) is a task orchestration and delivery agent. Use the runtime and configuration center to connect models and tools and set routing and permissions. Use the team workflow platform to assign tasks, collect delivery evidence, and coordinate independent verification.

## Install and start

**Node.js 22.14 or later is required.** Check the version before installation:

```bash
node --version
```

If the version is older than 22.14, switch with an installed Node version manager. For example, with NVM:

```bash
nvm install 22
nvm use 22
```

After Node meets the requirement, install and start the configuration center:

```bash
npm install -g @skillnull/tidu
tidu setup
tidu start
```

Open the configuration-center URL printed in the terminal. The guided flow detects the deployment, names the entry, connects a model, saves the draft when you click Save and continue, requests activation, and connects supported clients.

> [!NOTE]
> The npm installation command does not install or switch Node.js. Switch the current terminal to a compatible Node version before installing Tidu.

When a server has no usable browser, run the same setup in the terminal:

```bash
tidu start --cli
```

Verify the running system with two commands:

```bash
tidu doctor             # Check runtime, configuration API, and page
tidu setup verify       # Verify connectors without changing them
```

> [!TIP]
> Every advanced command supports `--help`. See the complete [CLI command reference](./CLI-REFERENCE.EN.md).

## 🔄 From goal to verifiable outcome

<p align="left">
  <img src="./assets/goal-to-verifiable-result.en.svg" alt="From goal to verifiable outcome" width="1080">
</p>

This path preserves three separate responsibilities:

- **Models reason:** understand the goal, propose plans, and assess outputs.
- **The kernel controls boundaries:** enforce budgets, approvals, state transitions, and recovery.
- **Evidence decides completion:** passing tests is not the same as satisfying the business goal; acceptance remains an explicit decision.

## 🧩 Five core mechanics

| Mechanic | Purpose | Critical boundary |
| --- | --- | --- |
| **Many entries, one core** | Codex, Cursor, CLI, and OpenAI-compatible clients share policy and capabilities | Never read or copy private host tokens |
| **Dynamic routing** | Select models by capability, known cost, verifiable privacy, observed latency, availability, and explicit failure signals | Unknown prices and quota data that is not integrated never drive replacement |
| **Cross-model collaboration** | Let configured secondary models participate for capability gaps, lower price-backed token cost, lower latency, higher availability, or failure fallback | Model pool, count, spend, and privacy bounds are explicit |
| **Runtime Secret Gate** | Detect, block, or replace sensitive information before egress | Recover real values only inside the current task's private memory scope |
| **Recoverable execution** | Use task capsules, checkpoints, and known-good configuration for recovery | Never replay uncertain non-idempotent work automatically |

See [Core Routing and Secret Gate](./CORE-DIFFERENTIATORS.EN.md) for implementation details and a reproducible example.

## 🧭 Choose the right path

| I want to… | Start here | State layer |
| --- | --- | --- |
| Unify personal models, Skills, and MCP servers locally | `tidu start` | SQLite, loopback-only by default |
| Coordinate team delivery without changing hosts | [Team workflow platform](#team-workflow-platform) | Dedicated team SQLite |
| Centralize policy, quota, and capabilities on a server | [Remote deployment](./REMOTE-DEPLOYMENT.EN.md) | Enterprise control plane |
| Preserve local IDE capabilities behind enterprise egress controls | [Remote deployment](./REMOTE-DEPLOYMENT.EN.md) | Server state + local private boundary |
| Build a model, Agent, storage, or history provider | `@skillnull/tidu/ecosystem` or Python SDK | Platform APIs, without duplicating the control plane |

### Connect a model source

AI-Tidu9 is not tied to a specific host or model provider. By default, it reuses an available model from an integrated host without asking you to re-enter its model name or key. It does not read or copy host credentials.

Model services from China and elsewhere follow the same integration rules: use a built-in provider channel, a compatible API, or a local model. API access still requires the endpoint, model, and credentials specified by the service.

[See model configuration and provider channels](./CLI-REFERENCE.EN.md) · [See host compatibility and runtime details](./RUNTIME-BEHAVIOR.EN.md)

## 🛠️ Operate, diagnose, and remove completely

```bash
tidu setup                 # Configure AI-Tidu9 and offer to restart hosts
tidu clients               # Inspect local client compatibility
tidu account               # Inspect reusable host login state
tidu channel list          # Inspect AI-Tidu9, official host, and provider channels
tidu doctor --json         # Generate a privacy-safe diagnostic summary
tidu uninstall             # Remove connectors, profiles, data, and installed content
```

Here is how the AI-Tidu9 runtime selects a model, preserves the native host experience, and supports switching modes and troubleshooting.

```mermaid
mindmap
  root((AI-Tidu9 runtime))
    Model routing
      One model call by default for ordinary requests
      Fill capability gaps according to policy
    Native host experience
      Native tools, progress, and errors
      Actual token usage for AI-Tidu9 turns
    Mode switching and troubleshooting
      Restore original settings on hosts that support mode switching
      Diagnostics and uninstall
```

Uninstalling preserves host accounts, conversations, unrelated settings, and custom database paths. [See runtime and host integration details](./RUNTIME-BEHAVIOR.EN.md)

## 🛡️ Trust boundaries and security promises

- Managed drafts, expert drafts, and the active snapshot are isolated. Saving never activates.
- Write and external tools require approval by default. Plugins and expert settings cannot bypass mandatory policy.
- Untrusted extensions fail closed without an external isolation executor. Node `vm` and ordinary Workers are not security sandboxes.
- Cross-device enterprise access requires an HTTPS reverse proxy and identity control. Never expose the management port directly.

> [!WARNING]
> The project is in real-world use and continuous maintenance. Production-critical workloads still require capacity, permission, security, upgrade, and rollback validation in the target environment.

<a id="workflow-platform"></a>
## Team workflow platform

Tidu ships `tidu-team-server` as an optional service for project rules, task steps, and delivery verification. It uses a dedicated SQLite database and does not share data or credentials with the standalone Tidu ANPA service. See the [team workflow platform guide](./TEAM-AGENT.EN.md) for server configuration, member access through compatibility commands, and verification.

The standalone Tidu ANPA service also provides a shared library of versioned tools. Workflows can pin a tool version, and clients can invoke it directly using their own member identity. [Shared tool library](./ANPA-EVOLUTION.EN.md#shared-tool-library)

### Team coordination workflow

```mermaid
mindmap
  root((Team coordination service))
    Connect existing hosts
      MCP and Skill
      CLI and optional executor
    Plan within project rules
      Pin the rule version
      Propose one step for server validation
    Implement and check locally
      Reuse models and workspace tools
      Replan from failure evidence
    Verify independently
      Reviewer or CI checks the same commit
      Send failed results back for rework
    Trace and resume
      Keep minimal evidence in SQLite
      Inspect and resume by task ID
```

### From goal to verification

1. **Submit a goal.** Start a task through the team client's CLI or MCP entry point. The service pins the project and rule version and assigns a task ID.
2. **Plan one step.** The host model proposes one step based on the current phase and available evidence. The service validates it before issuing it. If information is missing, mark the task `blocked` and start a new task after clarification.
3. **Implement and check.** The Agent uses approved local tools and reports a result summary. A failure triggers replanning on the same task. If the connection drops, resume with the same task ID.
4. **Verify independently.** After a local check passes, submit the full Git SHA. The task enters `waiting_verification`. An independent reviewer or CI that ran the checks verifies that same commit. A pass moves the task to `completed`; a rejection starts another planning round.

Trace spans the full workflow. The service keeps rule versions, step receipts, and verification results in a dedicated SQLite database. It does not collect full prompts, source code, or raw logs, and it does not automatically open pull requests, trigger CI, merge, or publish.

## 📚 Documentation and learning paths

| Document | Question it answers |
| --- | --- |
| [Team workflow platform guide](./TEAM-AGENT.EN.md) | How do I deploy the existing coordination service and connect through CLI or MCP? |
| [System Architecture](./ARCHITECTURE.EN.md) | How does a task move, and where are module, data, and deployment boundaries? |
| [Core Routing and Secret Gate](./CORE-DIFFERENTIATORS.EN.md) | How do dynamic routing, capability completion, and Secret Gate work? |
| [CLI command reference](./CLI-REFERENCE.EN.md) | How do I install, configure, diagnose, recover, and uninstall? |
| [Practical examples](./EXAMPLES.EN.md) | How do I connect a local model, client, enterprise pilot, or Provider? |
| [Open capability ecosystem](./ECOSYSTEM-SDK.EN.md) | How do I connect providers and third-party Agents safely? |
| [Python SDK](../sdk/python/README.EN.md) | How do I invoke the AI-Tidu9 Provider API from Python? |
| [Contributing](./CONTRIBUTING.EN.md) | What are the branch, commit, version, maintenance-line, and release rules? |
| [Remote deployment](./REMOTE-DEPLOYMENT.EN.md) | How do I deploy the server runtime while isolating cross-device access? |
| [Self-hosting without npm](./SELF-HOST.EN.md) | How do I deploy a prebuilt image from a development machine and configure team SQLite? |
| [Local development](./LOCAL-DEVELOPMENT.EN.md) | How do I start, verify, and stop the repository development environment? |
| [Trademark and attribution](./TRADEMARKS.EN.md) | How do renamed or commercial deployments describe their origin correctly? |
| [Changelog](./CHANGELOG.EN.md) | What changed in each published version? |

## 🛠️ Local development

Repository startup, Codex configuration acceptance, checks, and shutdown are maintained in the [Local development guide](./LOCAL-DEVELOPMENT.EN.md). The main user document does not duplicate development-environment operations.
