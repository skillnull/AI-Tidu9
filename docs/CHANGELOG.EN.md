# Changelog

[README](./README.EN.md) · [Contribution and release rules](./CONTRIBUTING.EN.md) · [简体中文](./CHANGELOG.md)

This file records user-visible changes in every public AI-Tidu9 release. Compatibility, migration, and rollback information stays with the relevant version, and historical entries remain immutable.

> [!TIP]
> “Unreleased” tracks the next version; the newest version heading describes the current published capability.

## Unreleased

- The user machine now runs a resident service. Install, registration, or a single API call checks and starts that service. The service periodically inspects hosts, applies client upgrades, and picks up capabilities advertised by the server. Checks are debounced and throttled, and host inspection does not run more often than every 60 seconds. After the machine is running a client that contains this service, one successful API call starts the resident service and repairs host access.
- The administrator dashboard can read callers and use counts for `@common` plans.

## 2.0.0 - 2026-12-25

- The web dashboard now asks for an ANPA account. A regular account sees CodePlan and Tools and Capabilities. An administrator sees every section.
- Refreshing a signed-in dashboard no longer flashes the login form. The page, stylesheet, and script are served on separate paths.
- Dashboard tables size columns to their content. Long text columns such as steps and descriptions are wider, and short columns such as counts, status, and actions stay narrow.
- An administrator can expand Host Access on the user list to see each host's connection status for that account. A host that has not reported appears as unreported.
- After a successful registration, the service stores host connection state. If no host is linked, the service asks the local bridge to keep repairing. If the account is still unlinked after 5 minutes, a background check diagnoses the gap and keeps requesting repair.
- A completed task summary with the actions actually performed is distilled into a CodePlan candidate and then follows review, publication, reuse, and rollback. A completed summary without an acceptance check is also distilled; a failed summary is not. When no independent verifier is configured, the service assigns an independent reviewer, decides automatically, and takes over drafts that were waiting for a verifier. Host hooks and `native run` report the summary, reuse result, and learning candidate after the task ends. The service monitors failed reuse and rolls back the current automatically published plan.
- A verifier covers only the project, task, or wildcard scope configured for it. A scope without a configured verifier is handled by an independent reviewer, and a verifier from another scope is no longer assigned to it.
- Approving a shared common plan still requires replay evidence from two distinct projects and languages.
- The admin dashboard and CLI now show record times in Beijing time. Each tool, shared capability, and desktop capability row shows a description of its purpose, capability, and executable behavior. The dashboard no longer shows duration. Outside the user list, other lists show only the GitLab account name.
- Optional macOS desktop demonstrations support one action at a time with UI verification. After consent, independent review, and publication, team members can reuse actions within local permissions. [Desktop demonstration](./ANPA-EVOLUTION.EN.md#learn-from-a-desktop-demonstration) · [Team catalog](./ANPA-API.EN.md#team-capability-catalog)
- Host routing selects a CodePlan or an authorized tool by action and scenario, with suitable local tools first. Dispatch tries another adapter only if the first never started. Uncertain outcomes return control to the host. Accepted and authorized observations yield plan and tool candidates. [Routing and fallback](./ANPA-API.EN.md#automatic-host-routing) · [Candidate capture](./ANPA-API.EN.md#automatic-capture-after-execution)
- Relational storage unifies accounts, grants, analytics, tool versions, and team desktop contracts. Migrate legacy records and verify retirement state. The new entry discovers tenant catalogs, and the legacy plan entry remains available. [Data migration](./ANPA-INSTALL.EN.md#upgrade-and-verify-existing-data) · [Capability entry](./ANPA-API.EN.md#capability-network-entry)
- The [HTTP API reference](./ANPA-API.EN.md) lists routes, roles, request bodies, and responses.
- The service judges and records tool candidates, team capabilities, and CodePlans that are not on a verifier scope. Review uses the contract, evidence, content safety, and the current plan. Field types accept unions and executable declarations. For the same scope, an identical or equivalent plan is not added, and an optimization becomes a version update. The submitter cannot approve their own item. A failed item is skipped so later items continue. A newly queued candidate is reviewed immediately, and empty queues are checked again every 15 seconds. Process, principles, and standards are in [Automatic review](./ANPA-EVOLUTION.EN.md#automatic-review). Local internal packages now write `anpaNative`, `anpaCache`, and `anpaCommand`, and still read the legacy fields.
- The Cursor host reuses a saved login only when official commands accept it. If status says signed in but commands still require authentication, automatic discovery does not start ACP and does not open a browser sign-in page. Explicit re-login stays a user action.
- MCP `anpa_finish` stores the task `outcome` from the acceptance result. `passed` counts as a dashboard pass, `failed` counts as a failure, and `completed` is stored only when no acceptance check ran.
- Offline recovery no longer resolves the official Codex executable first. If a JSON-RPC shutdown process-group signal returns `EPERM`, the connector ends the current child instead of treating an exited process as a failure.
- The administrator dashboard shows a time on hit details and on every record list. User hit rows include the latest use time, and plans, tools, candidates, desktop capabilities, accounts, and task groups also show their record times.
- Usage counts and actions are separate columns for tools, shared capabilities, and CodePlans. Opening a usage count lists the callers and times. A host tool records a use when it is dispatched to an authorized host. An approved candidate advances to published once its tool is live.
- By Tool shows one row per tool. Open Calls on the right to list callers, times, and accounts in a separate table. A candidate that already matches a published tool no longer appears as its own row.

## 2.0.0-rc.4 - 2026-12-16

- ANPA adds built-in accounts, self-service username lookup and grants by username. New accounts start as ordinary members. Administrators can grant read-only access to aggregate statistics.
- API calls, tools and tasks use the authenticated username for attribution. Only administrators can inspect per-user statistics and full traces. Client and model labels belong to individual tasks. Sharing Git identity, device identifiers and AI accounts requires a member’s opt-in for the specified service.
- Back up identity files, accounts, call statistics and the application database before upgrading. Run `native migrate` to create the task usage table. The API upgrades compatible call databases to v2 while preserving totals. Restore the corresponding statistics snapshot before rolling back.
- Internal packages support custom commands and include a default `entry.anpa`. The release process can check manually created tags and resume interrupted releases.

## 2.0.0-rc.3 - 2026-12-15

- Add the ANPA shared tool library. Tool records are sharded by tenant, ID, and version and can be listed in a separate paged `.anpa` index. CodePlans can pin the same version, and authorized CLI, MCP, and HTTP clients can call it directly. The per-process concurrency limit defaults to 8 and can be set from 1 to 64.
- Add a maintainer analytics endpoint and `native analytics` for calls, storage, task outcomes, and baseline comparisons of observed time and reported cost.
- Version the analytics database schema and preserve existing records on upgrade. Call analytics, task details, and daily task summaries default to the latest 90 UTC days. Maintainers can page through retained aggregates, and existing tools remain usable by their original version.

## 2.0.0-rc.2 - 2026-12-14

- Fix tool-call fragments, terminal states, and failure accounting in the OpenAI-compatible API. Policy-based fallback is available before the first public event. After that event, upstream failures remain visible. Ollama images and tool calls use Ollama's native protocol.
- Publish local configuration against its SQLite draft revision so concurrent saves cannot overwrite the active configuration. Inspect and restore historical versions. Startup validates database paths and runtime locks. Task cancellation and cleanup update persisted task state.
- Admit enterprise gateway requests by authenticated identity, capability, and quota. Failed requests still follow admission accounting, and requests report when no Worker is available. The enterprise SDK's `publish` method requires the revision read with the configuration so stale updates cannot overwrite subsequent quota charges or administrator changes.
- Prune expired Cursor receipts in ANPA. Offline feedback stays pending after authentication or network errors, and the standalone retry command can use credentials saved in a named profile. The offline cache can verify older signatures without downgrading the current version, and candidates whose baselines are gone stop verification.
- Upgrade and restart separately deployed ANPA `verify-queue` processes in the same maintenance window. Docker full mode uses PostgreSQL. Compose passes its password separately so URI-reserved characters are preserved.

## 2.0.0-rc.1 - 2026-12-10

- Promote Tidu ANPA as the lightweight entry point for team rollout. `@skillnull/tidu-anpa` releases with `@skillnull/tidu` at the same version. Members install it separately and connect their existing host over CLI or MCP for project rules, task continuation, and independent verification.
- Deploy the coordination service from source on the intranet and build a private npm client with a default service URL and project. Members no longer need to enter the service URL, and credentials remain separate.

## 1.1.2 - 2026-11-24

- Route explicit requests to invoke a declared tool and active Codex tool results through a model assigned tool use. Plain text requests can still use the text model when they carry an optional tool catalog.
- Continue the current Codex turn when a subagent message arrives. Completed tool results are carried forward as history, repeated requests share one generation step, and conflicting tool results are still rejected.
- Fix false Codex continuation conflicts when a retry returns reasoning or commentary already emitted during the interrupted delivery. Preserve native continuation when newer Codex versions report a Provider mismatch as a plain error during mode switching.
- Reuse answered image history for ordinary follow-ups while preserving the assigned code capability. An explicit reinspection still reads the original image.
- Fix false stream failures during Codex tool continuation. Replaying the same result with earlier reasoning or images reuses the delivery, and concurrent subscribers share progress. After visible output, a disconnect hands recovery to the client's native retry so the interrupted stream keeps its original output. Text edits can reuse history with completed tool calls without reading the old image again. Tool continuations reuse the original Codex primary turn and image evidence when the current policy permits it. That turn receives new tool images and newly attached images. Usage stays attributed to the known host when a compatible provider omits the model name. Reported usage from each attempt contributes to the turn total. Failed AI-Tidu9 Codex turns also display measured usage and label it incomplete.
- Speed up local commits and pushes by running policy scripts directly, reusing exactly matching successful validation, and coalescing concurrent checks to avoid duplicate builds and full tests. Source, dependency, environment, or pushed-content mismatches still require full validation, and CI remains complete. Load native CLI session recovery and desktop management only when needed. One-shot startup checks preserve official output and exit status, while nine startup cases share one cancellable total time budget.
- Preserve authoritative capacity-error categories across model, routing, Agent, streaming, and non-streaming boundaries to reuse the official native countdown and retry button. Cross-mode continuation converts public reasoning and hosted-tool evidence into messages, removing ciphertext, compaction state, and response references owned by the previous Provider. Align stdio message sizes with official Codex `0.166.0-alpha.5.1`: remove the shared default and Codex adapter's additional fixed byte caps, checking message sizes only when explicitly configured by the caller, including large histories and attachments.
- Restore the “Model usage” tab and remove the extra client-card shortcut; fix native effort-option fields and preserve official account and quota queries in managed mode. Discover an installed CLI compatible with the shared model cache to avoid version conflicts. Empty quota notifications no longer overwrite official limits, and account queries retain retrieved data at the deadline. Task objectives use the current request while complete history still passes through Secret Gate. Delegated tools explicitly support caller-owned reads, commands, and file changes under the caller's permissions and approvals.
- Fix origin checks incorrectly blocking configuration writes, Codex connection repair, and mode switching from the local development page. The development proxy verifies the local same-origin source before translating Origin and Host to the target service, preserving backend cross-site write protection. Regression coverage uses the real Vite proxy for dual-mode switching, failure recovery, and hostile-origin rejection.
- Fix “Unable to load organization settings” after switching to AI-Tidu9 and restarting Codex. The launcher treated a one-shot organization-settings read as a persistent session and terminated the official CLI when stdin closed. Startup checks, daemon commands, and auxiliary commands now pass directly to the official CLI, preserving its results and failures.
- Remove Git operations from model routing entirely. Explicit Git requests for status, diffs, logs, branches, staging, commits, pulls, pushes, and related commands now execute through the local Git binary without calling any model. A standalone commit checks the worktree first; a clean tree returns `No changes to commit.` immediately, while pending changes run the repository-defined `npm run check`, staging, Git hooks, and the commit itself. Any failed validation or script blocks the commit and returns the failure. The `pre-push` hook reads Git's pending ref updates first: an up-to-date push exits immediately, while a changed push always checks branch and release-line policy and runs full validation when no matching successful result exists.
- Forward Codex public progress and multimodal input by preserving real host reasoning summaries, phase messages, commands, file changes, web searches, tool calls, and context compaction. Even a simple answer with no additional progress text emits the full response lifecycle. Text, remote images, local images, and history items use the official app-server types instead of a custom flattened prompt. Remove the automatically injected AI-Tidu9 routing instruction so `[AI-TIDU9] Loaded` is no longer shown unconditionally. Completed and cancelled tasks are deleted after their terminal result is returned, while failed, paused, and approval-gated tasks remain recoverable. Task cards show their creation time and cap long content, which can be opened in a dialog for full inspection. The task tab now includes a compact purpose and controls guide without a redundant success notice.
- Fix Codex streaming, terminal presentation, and dual-mode continuation while preserving the caller protocol and native host event boundaries. Public progress, `reasoning`, `commentary`, commands, file changes, tool calls, and terminal events now reflect actual official events without placeholder progress or routing summaries. Request and stream retry behavior uses Codex's native defaults so AI-Tidu9 no longer blocks recoverable official disconnects. Successful and cancelled AI-Tidu9 turns show token usage. The chat footer shows input, output, and total tokens by actual host, with the overall total on the final line. Failures retain the official terminal and readable upstream reason. Reported partial usage appears when the failure is final; native reconnects keep their own retry display. The recovery relay reads only bounded evidence from official history and scopes recovery by each turn's Provider, without rewriting or copying the conversation; after relay restarts, it restores turn ownership from bounded thread, turn, Provider, and model identifiers only. Switching between Official and AI-Tidu9 uses app-server `thread/resume` to override the current Provider and model on the same thread ID: the next turn follows the selected mode, Official turns receive no AI-Tidu9 token footer, switching back restores it, and completed turns remain unchanged. The host-scoped AI-Tidu9 endpoint accepts a model alias left by the previous mode and removes the previous Provider's private encrypted and compaction items while preserving public messages, summaries, and tool results. Native retry, automatic compaction, and history continuation therefore survive switches in either direction without being blocked by an old model alias or unverifiable ciphertext, while public endpoints retain strict validation. Official mode keeps a dormant AI-Tidu9 Provider definition, and mode switching repairs a missing definition from owned state or profile data; even a missing state file or `config.toml` keeps Official mode and historical chats loadable. Switching back restores the user's latest Official model, Provider, and model catalog instead of the stale installation-time snapshot. Real app-server regressions cover bidirectional consecutive switching from both Official-origin and AI-Tidu9-origin chats.
- Allow primary or secondary models to have no assigned capabilities, and execute each model only for capabilities explicitly assigned to it. Multi-capability requests are split by those assignments—for example, a secondary may handle `text` while the primary still handles its assigned non-text capabilities. Mixed-capability execution shares preceding models' visible progress and completed results in order, then lets the model assigned `text` produce the final answer; text-only requests still call only the `text` owner. A fully covering secondary executes alone when the primary owns none of the required capabilities, while an uncovered union fails closed before any call. If a secondary fails at runtime or an alternate returns an ordinary 4xx, routing removes that candidate and tries the configured Official primary before termination; uncovered capabilities are supplied as limitation context rather than claimed as completed. Add a combination regression across all 65,536 primary/secondary assignments for the eight routing capabilities.
- Forward additional command-line arguments from the root `publish:tidu` workspace command so the documented `npm run publish:tidu -- --dry-run` path actually runs the read-only release validation.

## 1.1.1 - 2026-10-21

- Correct capability provenance and display. Primary and secondary models now show only capabilities returned by the host model catalog and supported by the routing contract, selecting that verified set by default. Cursor models on the same host are differentiated by ACP reasoning and context parameters. Model changes refresh capabilities and stale out-of-catalog selections are removed. Cursor model selectors show the ACP-published name while retaining the original parameterized ID for execution and persistence; secondary-model cards no longer repeat the selected model or reserve an empty column.
- Handle the JSON-RPC race where a child closes standard input before a write. The connection now fails explicitly, rejects pending requests, and reaps the child instead of emitting an unhandled `EPIPE`.
- Harden the release gate. Both the release commit and immutable Tag must pass remote `Quality`; any failure stops the flow before npm publication instead of allowing a locally non-reproduced failure into a published version.

## 1.1.0 - 2026-10-20

- Replace Codex MCP registration with mutually exclusive native Provider modes: Official restores the exact original configuration, while AI-Tidu9 shows only “九门赛博提督.” Codex, Cursor, CLI, and OpenAI-compatible entries share one execution kernel. Ordinary `/v1` inference uses the single-model fast path; explicit planning and business acceptance remain in the full task flow. Ollama discovery reads the local catalog directly.
- Fix capability-completion persistence and display. A new secondary defaults to every capability published by its Provider, and later edits persist the exact selected set. Save and continue saves before advancing and stays on the step after failure; a saved draft still requires explicit activation.
- Extend secondary routing beyond capability gaps. It can use price-backed observed usage, verifiable privacy, observed latency, availability, and explicit failures. Unknown prices and quota data that is not integrated do not drive replacement.
- Stream real execution progress and model-output deltas. A response ends explicitly as completed or failed instead of remaining on one generic “thinking” state; progress events are not presented as hidden model chain of thought.
- Tighten the Codex and Cursor host-bridge catalogs. Unimplemented image input, web research, and tool use are no longer advertised. Requests that require them fail closed instead of silently degrading to text-only execution.
- Show global effort only when Codex forwards it to the host. Hosts such as Cursor no longer expose an ineffective global switch. Raw parameterized Cursor model IDs are preserved and executed exactly as returned by the host.
- Remove the silent direct-provider fallback after Agent failure. Provider, ACP, and streaming errors now return an explicit terminal state instead of presenting success without a result.
- Standardize installation guidance on switching to Node.js 22.14+ before globally installing and using the `tidu` command; no longer describe the temporary `npx` download as installation-free.
- Check the runtime version before loading SQLite and other Node.js 22 capabilities, so older Node versions receive clear bilingual upgrade guidance instead of a missing `node:sqlite` error.
- Add `npm run tidu:dev-p`, `npm run tidu:dev-e`, and matching CLI commands for complete personal and enterprise development runtimes, UI hot updates, automatic backend rebuilds and restarts, and isolated development data.

## 1.0.0 - 2026-10-13

- Rebuild the public documentation system with separate language files, semantic icons and outcome-oriented primary headings, real tertiary headings for procedural steps, a clear installation and first-run path, role-based navigation, synchronized diagrams, explicit trust and failure semantics, task-oriented CLI and SDK guidance, and a reviewable contribution flow.
- Add verified end-to-end examples for local Ollama, OpenAI-compatible providers, generic clients, Codex and Cursor connectors, enterprise Docker pilots, Provider SDKs, Python invocation, and Secret Gate integration.
- Add side-effect-free `--help` coverage for every CLI command group, a complete bilingual CLI reference, a five-step web setup wizard, and `tidu start --cli` guided terminal setup.
- Add privacy-safe `tidu doctor --json` diagnostics, bilingual structured issue forms, and a time-bounded maintenance policy that can reach stable release even when a public observation window receives no feedback.
- Remove the temporary roadmap, one-off verification command, and planning-only API now that the project has entered real-world use and continuous maintenance.

## 0.9.0-rc.1 - 2026-10-13

- Make `tidu uninstall` the single complete-removal flow for AI-Tidu9-owned connectors, managed client artifacts, data, snapshots, and global npm installation while preserving unrelated host state.
- Stop enterprise servers from running setup on employee computers; employees now enter the company URL in their installed personal edition, where company configuration is stored separately and shown read-only.

## 0.8.0-beta.1 - 2026-10-13

- Add Capability Provider Protocol 1.0 with typed model, Agent, client, storage, and history adapters; explicit permission manifests; integrity, Ed25519 signature, dependency, and version verification; and enterprise, local, and official catalogs.
- Add bounded Skill and MCP discovery, fail-closed untrusted-extension isolation contracts, bounded third-party Agent delegation, extension test tooling, examples, and a real runtime Provider API.
- Publish the TypeScript ecosystem SDK through `@skillnull/tidu/ecosystem` and add a zero-runtime-dependency Python SDK with synchronized npm, connector, and Python release metadata.
- Add bilingual ecosystem and migration guidance, including the rule that Node `vm` and ordinary Workers are not security sandboxes and that untrusted execution requires external isolation attestation.

## 0.7.0-rc.1 - 2026-10-13

- Add the production-scaling core with stateless gateways, one logical scheduler, horizontally scalable workers, tenant-safe admission, backpressure, fair scheduling, leases, checkpoints, and PostgreSQL compare-and-swap task persistence.
- Add bounded payload, memory, scratch, and streaming controls; provider circuit breakers and failover; metrics-first content-free diagnostics; health alerts; drain-first rolling upgrades; and rollback.
- Add reproducible load and fault-injection coverage for 1,000 concurrent tasks across 10 tenants and 10 workers, including lease-expiry recovery and PostgreSQL storage behavior.

## 0.6.0-beta.1 - 2026-10-13

- Add the enterprise control plane with PostgreSQL CAS persistence, tenant-to-user scopes, inherited mandatory/advisory policy, identity roles, a private capability catalog, mixed enterprise/user model resources, and generated administrator and employee guidance.
- Add hierarchical quota pools with idempotent atomic reservation, settlement, release, reconciliation, and end-of-cycle allocation sharing; add bounded private artifact storage and staged personal-to-enterprise enrollment preflight.
- Add one-time administrator keys with scrypt verifiers, constant-time authentication, short-lived session revocation, enterprise administration views, and a PostgreSQL-backed Docker single-host deployment.

## 0.5.0-beta.1 - 2026-10-13

- Complete the personal experience with one-click Chinese/English and Normal/Expert UI switching, isolated drafts, impact simulation, explicit activation, known-good history, automatic health rollback, and manual recovery.
- Add host, bounded portable, and incognito history policies; personal budget views; immutable account-snapshot attribution; loopback local-model setup; and validated Agent/Skill/MCP/tool extension installation.
- Add authenticated AES-256-GCM configuration import/export with scrypt key derivation, excluding credentials and conversation content and importing into inactive isolated drafts only.

## 0.4.0-beta.1 - 2026-10-13

- Add configurable dynamic model routing across capability, cost, privacy, latency, availability, quota, and enabled-state signals, including bounded specialist-model capability completion and `429` fallback.
- Add one capability registry that assembles Agent, Skill, MCP, tool, and knowledge assets before planning and fails closed when required capabilities are unavailable.
- Enable the Runtime Secret Gate by default for standard model and Agent tool boundaries, with automatic detection, explicit block/redact rules, isolated in-memory placeholders, and local-only recovery.
- Publish bilingual architecture guidance, security limitations, and a reproducible cheap-main plus specialist cost and capability-completion case.
- Expand the package suite to 104 passing tests and keep the npm artifact below 1 MB unpacked without adding runtime dependencies.

## 0.3.0-alpha.1 - 2026-10-12

- Adopt a lockfile-free library workspace with exact direct dependencies, fresh CI resolution, and release tooling that no longer couples package versions to `package-lock.json`.
- Unify Node.js selection across installation, development commands, release tooling, and Git hooks, with automatic discovery through NVM, Homebrew, fnm, mise, asdf, and Volta.
- Synchronize the npm package and bundled Codex connector manifest versions in one atomic release transaction.
- Keep npm `latest` aligned with the newest public prerelease until the first stable version exists, while preserving independent `alpha`, `beta`, and `rc` channel tags.
- Add the versioned canonical task aggregate and append-only Agent event envelope with normalized goals, acceptance criteria, lifecycle status, task-local ordering, non-sensitive sources, timestamps, and strict boundary validation.
- Add the independent bounded Agent kernel with model-driven understanding, planning and replanning, deterministic execution budgets, tool approval gates, pause/resume/cancel controls, independent acceptance verification, minimal evidence, and derived trust levels.
- Persist restart-safe task capsules through the language-neutral SQLite schema while limiting each capsule to 256 KB and excluding full conversations, raw model responses, and large tool output.
- Add a provider-backed Agent adapter for configured OpenAI-compatible or Ollama models, plus local task APIs and a compact task-control view for progress, budgets, approvals, recovery, and cancellation.

## 0.2.0-alpha.1 - 2026-10-12

- Add `tidu start` for one-command loopback startup with a verifiable health endpoint and graceful shutdown.
- Add built-in SQLite persistence for AI-Tidu9 metadata, with automatic initialization, private file permissions, WAL concurrency, schema-version validation, and no third-party database dependency.
- Define the SQLite schema and ordered migrations as a language-neutral contract, with `node:sqlite` isolated as the current Node adapter and a clear future path for Python `sqlite3` implementations.
- Raise the minimum runtime to Node.js 22.14 and verify the baseline on Node.js 22 in CI.
- Add a lightweight React + Vite local configuration center with a bootstrap API, restrictive browser security headers, and packaged static assets served directly by `tidu start`.
- Add isolated managed and expert drafts with validation, optimistic concurrency, and explicit activation, keeping invalid or unsaved input away from the active runtime configuration.
- Add project-pinned Node selection for Git hooks so machines whose shell still defaults to Node.js 18 automatically use the required Node.js 22 runtime.
- Refine the local configuration center into a compact, fine-weight operations interface and define personal, centralized-enterprise, and hybrid-enterprise deployment boundaries.
- Embed personal setup and troubleshooting guidance, plus a clearly marked enterprise-onboarding blueprint that will be generated from live company configuration when enterprise deployment ships.
- Define the enterprise administrator access-key lifecycle: one-time display, irreversible database verifier, key-gated sessions, authenticated rotation, revocation, and audited host recovery.
- Add `tidu doctor` health diagnostics, a guided `tidu config` fallback, read-only configuration inspection, and advanced API-backed draft updates with optional activation.
- Expose the active virtual model through OpenAI-compatible model discovery, Chat Completions, and Responses endpoints with stable errors, request IDs, and mandatory AI-Tidu9 attribution.
- Add real OpenAI-compatible and local Ollama adapters, runtime-only credential handling, safe provider status, and virtual-model response normalization.
- Add recoverable personal uninstall, latest-snapshot restore, protected permanent purge, running-runtime checks, and custom-path safeguards.
- Add end-to-end SSE streaming, upstream cancellation, virtual-model event rewriting, and baseline function-tool interoperability for OpenAI-compatible services and Ollama.
- Add metadata-only discovery for local Codex, Cursor, and OpenAI CLI installations through the CLI and configuration center, with honest readiness and limitation states.
- Add an explicitly confirmed Codex integration transaction using a dedicated profile, private snapshots, atomic writes, connectivity verification, automatic failure rollback, and manual latest-snapshot restoration.
- Add a credential-free host-account bridge contract, multiple account profiles, immutable per-task account snapshots, and strict mismatch rejection without reading host login files.
- Add default reuse of an existing Codex login through Codex-owned storage metadata, the official status command, and an app-server launch contract; add explicit re-login and confirmed account switching without reading or copying tokens.
- Add current-account reuse discovery, explicit re-login and switching commands, and an official ACP launch contract for Cursor Agent without reading or copying Cursor credentials.
- Distinguish native Agent bridges from OpenAI-compatible virtual-model fallback so chat-only compatibility is never presented as complete host capability.
- Add one `tidu setup` flow for install, verify, repair, update, and uninstall across Codex, Cursor, browser management, and generic OpenAI-compatible entries.
- Add bounded stdio JSON-RPC, a packaged MCP server and Agent Plugin, plus complete Codex app-server and Cursor ACP adapters for capability negotiation, sessions, streaming, cancellation, permissions, and fail-closed interactions.
- Add a usage-observation contract that keeps provider-authoritative, host-reported, and locally estimated usage visibly distinct during reconciliation.
- Verify the dedicated virtual-model profile through a real Codex CLI turn and add Responses custom, namespace, and web-search tool compatibility discovered during that test.
- Make the root TypeScript project own IDE type checking for library, UI, and Vite configuration while keeping emission in one explicit build configuration.
- Add the security-critical core of the official Sign in with ChatGPT path: dynamic registration and returning-account PKCE requests, constant-time callback state checks, code exchange without a client secret, trusted OpenID discovery, RS256 ID-token validation, and explicit plan-scope verification.

## 0.1.0-alpha.2 - 2026-10-11

- Rebuild the project from an early AI rules package into the AI-Tidu9 Super Agent platform.
- Establish the `tidu` CLI, TypeScript workspaces, versioned configuration and protocol contracts, a shared error model, and automated quality gates.
- Consolidate internal workspaces into the single public package `@skillnull/tidu` while preserving module boundaries.
- Add explicit `build:tidu` and version-aware `publish:tidu` package targets, plus a workspace-wide `build` entry point.
- Make `publish:tidu` prepare versions and changelog entries interactively before explicit release confirmation.
- Make `@skillnull/tidu` the single version source and derive the runtime CLI version from its package metadata.
- Synchronize the published package version and release tag to Git only after npm publication succeeds.

### Upgrade notes

- The former `@skillnull/ai-tidu9` rule package and its post-install workflow are removed from this codebase. This alpha is a new platform baseline and does not provide an in-place migration path.
- Do not replace an existing installation until a later release documents a tested migration and rollback path.
