# System Architecture

[README](./README.EN.md) · [Examples](./EXAMPLES.EN.md) · [Core mechanics](./CORE-DIFFERENTIATORS.EN.md) · [CLI](./CLI-REFERENCE.EN.md) · [简体中文](./ARCHITECTURE.md)

AI-Tidu9 uses a modular architecture with one core, multiple entry points, and replaceable adapters. An individual runs one lightweight process. Teams and enterprises can add PostgreSQL, gateways, and workers without changing the core protocol.

## 🧭 Design principles: non-negotiable boundaries

| Principle | Architectural consequence |
| --- | --- |
| **Separate intelligence from control** | Models handle uncertain reasoning; the kernel owns budgets, permissions, state, and acceptance |
| **Separate entry from capability** | Hosts are entry points; models, Agents, Skills, MCP servers, and knowledge share one capability contract |
| **Reuse the current model by default** | Delegate to the signed-in host's current model; only an explicit provider choice overrides it |
| **Bound by default** | Every task has explicit step, time, spend, tool-call, and output-size limits |
| **Minimize state** | Retain recovery capsules and evidence instead of copying full conversations or raw model output |
| **Make failure explicit** | Rejection, degradation, pause, rollback, and recovery are states, not silent fallbacks disguised as success |

## 🗺️ Architecture at a glance

```mermaid
flowchart LR
  User[User goal] --> Surface[Codex / Cursor / CLI / Browser]
  Surface --> Entry[Connectors and virtual-model entry]
  Entry --> Gate[Policy, approval, and Secret Gate]
  Gate --> Kernel[Agent kernel<br/>Lifecycle · Route · Execute · Check]
  Kernel --> Router[Dynamic routing and capability completion]
  Router --> Models[Current host model / external models / Ollama]
  Router --> Assets[Agent / Skill / MCP / Tool / Knowledge]
  Models --> Kernel
  Assets --> Kernel
  Kernel --> Capsule[(Bounded task capsule)]
  Kernel --> Result[Verifiable result]
```

The core does not replace model reasoning or hard-code domain logic. It selects capabilities, limits cost and risk, retains minimal recovery state, and ensures that every request ends in an explicit completed or failed state. The full task flow can also verify business acceptance criteria; ordinary inference performs a response-completeness check only.

Ordinary streaming inference preserves the caller's protocol and the host's native event boundaries. Host adapters dynamically translate public progress, answer, and terminal events from negotiated capabilities and the official events actually received. Unknown new phases fall back to visible output and the host terminal state instead of being blocked by a closed local enum. Generic OpenAI clients receive Responses or Chat Completions events. When a Codex request declares tools, app-server `dynamicTools` produces real calls that are returned to the caller for native execution. Reads, searches, edits, and commands enter the native activity list, including in-progress command state, instead of being flattened into `reasoning`. Reasoning summaries and `commentary` messages retain their types, phases, native IDs, and `summary[]` parts; line breaks within a part do not create new messages, and repeated completion events are handled by native ID. Waits inject no placeholder progress text. Successful and cancelled AI-Tidu9 turns show token usage, including cross-host image requests and their follow-ups. The chat footer shows input, output, and total tokens by actual host, with the overall total on the final line. The standard Responses receipt reports request-level usage. In the local `GET /api/capability-completion` response, `records[].observation.calls` lists model calls in execution order, including retries and each call’s reported cache and reasoning tokens. `measuredTotalTokens` sums the reported totals, and `complete` indicates whether all calls reported usage. The runtime keeps the latest 50 records per originating host in memory. Official turns keep their native display. Failed AI-Tidu9 Codex turns retain the official terminal and readable upstream reason and show an incomplete Token total when usage has been reported. The relay reads official history only, scopes recovery by each turn's Provider, and restores cancelled AI-Tidu9 commands, tokens, and elapsed time, along with reported usage from failed turns without rewriting or copying the conversation. It retains turn ownership across relay restarts with only bounded thread IDs, turn IDs, Provider names, and model identifiers. Mode switching uses official `thread/resume` to apply the current Provider and model to the same thread ID, so the next turn follows the current mode and completed turns stay unchanged. Only the Codex host-scoped AI-Tidu9 endpoint normalizes a model alias left by the previous mode; other hosts and public endpoints retain strict validation. Cross-Provider history removes private ciphertext and compaction items while keeping public messages, summaries, and tool results, so native retry, automatic compaction, and history continuation remain recoverable after switches in either direction.

Dynamic model routing sits after host entry and before model Providers. Hosts submit both goals and host identity to the same Agent kernel. Each host independently declares a preferred primary, capabilities, cross-host secondary models, capability labels, cost evidence, and per-request limit. A capability assignment may be empty. A zero-capability model does not execute, and an uncovered union of primary and secondary assignments fails closed before any model call. Every secondary must come from another host and execute through that host's Provider; an unavailable target host fails closed without borrowing another host's credentials. Routing first filters by capability, verifiable privacy, and current availability, then compares observed usage with comparable known prices, observed latency, and availability. For an image request with a capability gap, routing first looks for a single eligible secondary that covers the request. If the work must be split, only one step per route receives the images. A dedicated image reader retains the conversation and caller constraints. The writer receives the final output format and optional tools. Verified tool results can resume the original Codex primary turn when the current policy still authorizes that model. The turn reuses prior image evidence, receives new tool output and newly attached images, and preserves the original projection of historical images. For a dedicated Codex reader, the official prompt preview under the same effective settings identifies duplicate native permissions, project instructions, and environment context. Matching requires the same role, type, and text. Unverified content is forwarded in full. Ordinary directory names in permission paths do not request skills. An ordinary revision can reuse the earlier work when the request history supplies both the original image and its subsequent draft. Codex Responses can retain observations in memory after an answer is delivered, capped at 8 KiB per entry and 128 entries, with a ten-minute expiry. Reuse requires matching request history, embedded image digest, delivered answer, caller identity and current reader/writer permissions. A returned message ID or native session identifier binds the branch. Changed instructions or a mutable image reference fall back to the public draft. The cache retains observations and verification metadata. A new attachment, an explicit recheck, or a missing verified visual fact requires an actual image read. The writer can request that check on a historical image, and the server sends the original to an eligible vision model. Explicit skills, tools and caller-required capabilities take precedence. Explicit two-model diagnostics retain their configured behavior. Other requests continue to use capability coverage and measured advantages. Before public output starts, a `429`, service failure, or ordinary client error from an alternate removes that candidate and reroutes, including an attempt with the configured Official primary. Any uncovered capability is supplied as limitation context. Unknown prices and quota data that is not integrated do not drive replacement. History retains only non-secret host and model identifiers, required capabilities, selection reason, outcomes, and timestamps for local, personal, and enterprise status views.

When delegating to a new host thread, public reasoning summaries and hosted tool activity provide replayable text context, while caller-owned tool calls and results retain their structure. Unverifiable native reasoning state is not injected into another thread. Live reasoning and progress sent to the client retain native types, IDs, and parts. After a primary failure, an incapable secondary must not replace the original error with a successful refusal response.

## 🧱 Module map: responsibilities and exclusions

| Area | Code modules | Owns | Does not own |
| --- | --- | --- | --- |
| Entry and host | `cli`, `clients`, `accounts`, `connectors`, `openai` | CLI, client discovery, official account delegation, MCP/ACP, and OpenAI-compatible entry | Never copies host credentials or presents unverified host capabilities |
| Configuration and control | `runtime`, `config`, `config-center` | Service startup, isolated managed/expert drafts, active publication, management API, and UI | Saving a draft never activates it; the UI is not the only control channel |
| Agent kernel | `core`, `protocol`, `agent` | Goals, plans, budgets, approvals, recovery, evidence, and acceptance | Provider-private messages never become core state |
| Models and capabilities | `routing`, `providers`, `capabilities`, `ecosystem`, `usage` | Use the current model through Codex app-server or Cursor ACP by default; allow Ollama and OpenAI-compatible provider overrides | Never reads or copies host credentials; estimated cost never impersonates provider billing |
| Security and organization | `security`, `enterprise` | Runtime redaction, organization policy, roles, quota pools, and administrator access | Plugins and expert settings cannot bypass mandatory policy |
| State and scaling | `storage`, `scaling` | SQLite/PostgreSQL adapters, task capsules, admission, leases, workers, and recovery | Never stores full conversations, raw model responses, or large tool output |

The modules in this table belong to the `@skillnull/tidu` main package and do not install separately. The main package also provides the lightweight `tidu-team-server` coordination service. The member-side CLI, MCP entry point, and Skill come from [`@skillnull/tidu-anpa`](./TEAM-AGENT.EN.md), a separate install released at the same version.

The standalone ANPA service manages CodePlans by project and task. Its shared tool library stores records by tenant, tool ID, and version. Trusted sources maintain those records. Workflows can pin the same record, and authorized CLI, MCP, and HTTP clients can resolve and call it directly. A separate paged `.anpa` index supports discovery. Calls look up one version file, check tenant and member access, and run the adapter under a configurable per-process concurrency limit. [ANPA tool library architecture and setup](./ANPA-EVOLUTION.EN.md#shared-tool-library)

ANPA aggregates statistics by tenant. Request counts and tool durations accumulate in memory and are written in batches to an optional SQLite store. Maintainers query calls, storage, and task outcomes through the same interface and can compare reported duration and cost across two windows for the same task. [ANPA analytics](./ANPA-EVOLUTION.EN.md#anpa-analytics)

## 🔄 Task flow: fast inference and full tasks

Ordinary `/v1/chat/completions` and `/v1/responses` requests call the selected model once by default. They perform policy and capability checks, record the execution lifecycle, and check response completeness. A streaming Responses request preserves the native reasoning and message phases, with text-free protocol heartbeats during waits. Model execution has no AI-Tidu9-local deadline and waits for the official host to report completion, failure, or cancellation. Cancelling a secondary closes with a cancelled terminal. A secondary failure before public progress, text, or tool output can reroute and try the Official primary. Once public output starts, the stream retains its own failure terminal. An Official primary that lacks the originally assigned capability receives explicit limitation context instead of presenting that gap as completed work. Failures use the protocol failed terminal and readable upstream reason without an added synthetic message or raw protocol JSON. Execution records keep the configured model separate from the host-confirmed model. Goal decomposition, checkpoints, tool approval, and independent business acceptance belong to the full task flow:

```mermaid
sequenceDiagram
  participant Client
  participant Gate as Governance boundary
  participant Agent as Agent kernel
  participant Route as Router
  participant Capability as Model/capability

  Client->>Gate: Submit goal and context
  Gate->>Gate: Check policy, secrets, and approvals
  Gate->>Agent: Forward compliant input only
  Agent->>Route: Request the capability required by a step
  Route->>Capability: Select the main model or a specialist
  Capability-->>Agent: Return output and minimal evidence
  Agent->>Agent: Verify, replan, or request approval
  Agent-->>Client: Return result, trust level, and evidence
```

Tasks use append-only events and monotonically increasing revisions. Write or external tools require approval by default. Non-idempotent work is not replayed after an uncertain interruption. A task capsule is capped at 256 KB and retains only its plan, checkpoint, bounded summaries, budget, and minimal evidence.

### Failure semantics

| Event | Default action | Reason |
| --- | --- | --- |
| Required capability is unavailable | Reject before execution | Never let a model pretend it has a capability |
| Main model returns `429` | Mark it unavailable in the current process and reroute | Preserve continuity without hiding the switch |
| Specialist fails | Try the next eligible candidate within budget, otherwise fail closed | Capability completion cannot exceed spend or call bounds |
| Non-idempotent result is uncertain | Pause for human review | Prevent duplicate charges, sends, or writes |
| A candidate fails its health check or revisions change during the check | Keep the active configuration and reload the draft on conflict | Only a checked draft with matching revisions can take effect |
| Worker lease expires | Reassign from the latest checkpoint | Recover work without copying full context |

## 🏗️ Deployment: individual, team, and enterprise

```mermaid
flowchart TB
  subgraph Personal[Personal local]
    PClient[Local clients] --> PCore[Single-process core]
    PCore --> SQLite[(SQLite)]
  end
  subgraph Central[Central enterprise]
    EClient[Employee clients] --> Gateway[HTTPS enterprise gateway]
    Gateway --> Control[Policy / quota / capability catalog]
    Control --> Postgres[(PostgreSQL)]
  end
  subgraph Hybrid[Hybrid enterprise]
    HClient[IDE and local files] --> LocalGate[Lightweight local connector and redaction]
    LocalGate --> HGateway[Enterprise gateway]
    HGateway --> Workers[Scalable workers]
  end
```

- **Personal local:** listens on `127.0.0.1`, uses SQLite, and requires neither Docker nor an external database.
- **Central enterprise:** ordinary OpenAI-compatible clients need no local installation; the gateway owns purchased quota, policy, and server capabilities.
- **Hybrid enterprise:** install a lightweight device connector when IDE context, local Skills/MCP servers, or redaction before egress is required.

Employee model requests use an identity and organization scope verified by the trusted gateway. The runtime enforces inherited policy, virtual-model access, and request quotas. The standard container's scheduling endpoint requires an embedding service to register a matching business worker on the same control plane through the SDK. Admission checks and insertion run in a serialized PostgreSQL transaction. A separate remote worker protocol, scheduler high availability, and production capacity acceptance remain pending. [Enterprise deployment guide](./REMOTE-DEPLOYMENT.EN.md#employee-access-and-quotas)

### Technology choices and boundaries

| Choice | Why it is used | When not to keep using it |
| --- | --- | --- |
| **Node.js + TypeScript** | One type system spans CLI, HTTP, Agent kernel, connectors, and the React configuration center | Third-party capabilities should integrate through protocols or SDKs instead of being rewritten in Node |
| **SQLite** | Zero external dependencies for personal mode, one file, WAL concurrency, and low operational cost | Move to PostgreSQL for multi-instance writes, enterprise concurrency, and centralized governance |
| **PostgreSQL** | Enterprise scopes, transactions, quota reconciliation, CAS task state, and horizontal scale | Personal local mode should not inherit this deployment burden by default |
| **React + Vite** | Independently built configuration center with fast iteration and shared TypeScript contracts | The page is only one management channel; servers retain an equivalent CLI path |
| **Python SDK** | Gives the Python ecosystem a zero-runtime-dependency platform API client | Never duplicate storage, policy, or scheduling control planes in Python |

## 💾 Data boundary: retained and excluded state

```mermaid
flowchart LR
  HostHistory[Full host conversation] -. stays with host .-> Host[Codex / Cursor]
  Runtime[AI-Tidu9 runtime] --> Capsule[Task capsule]
  Runtime --> Metadata[Configuration, policy, usage metadata]
  Secret[Runtime secret] --> Memory[Short-lived isolated memory]
  Memory --> Placeholder[External placeholder]
```

AI-Tidu9 retains only the data required for its own operation. Full conversations can stay with the host or use explicitly bounded local history. Keys, tokens, passwords, raw model responses, and large tool output never enter task storage.

## 🔌 Client compatibility matrix

| Client | Preferred entry | Capability owner | Current boundary |
| --- | --- | --- | --- |
| Codex app, CLI, and IDE | Native dual modes + Responses | Official Codex account, session, and permissions | One thread uses the current mode per turn; completed turns are never rewritten |
| Cursor Desktop and Agent CLI | Host connector; authorized CLI through ACP | Cursor host and CLI account | Goals enter the same Agent kernel; desktop login cannot be copied into CLI credentials |
| Generic OpenAI client | `/v1/models`, Chat Completions, Responses | AI-Tidu9 model pool and Agent kernel | Client-specific extensions require separate verification |
| Browser | Configuration center or enterprise gateway | AI-Tidu9 runtime | Cross-device access requires HTTPS and identity control |
| Ollama | Upstream model adapter | Local model | It is a provider, not a host client |

The Codex host bridge uses the official app-server `text`, `image`, and `localImage` inputs plus native host tool events. It publishes text, structured output, reasoning, code, vision, tool use, long context, and web research. Conversation history is injected as official Responses items instead of being serialized into a custom text prompt. Other host bridges such as Cursor continue to publish only capabilities verified through their current protocols.

## 🛡️ Architecture invariants

1. Every model and tool egress crosses the same policy and Secret Gate.
2. Managed drafts, expert drafts, and the active snapshot are isolated; saving never activates.
3. One runtime owns SQLite writes; cross-language SDKs use platform APIs.
4. Extensions pass protocol, integrity, signature, and permission checks first. Untrusted extensions fail closed without an external sandbox.
5. Configuration and protocols are versioned; breaking changes require migration and rollback.

See the [CLI command reference](./CLI-REFERENCE.EN.md) for installation and troubleshooting, and [Core Routing and Secret Gate](./CORE-DIFFERENTIATORS.EN.md) for routing details.
