# Runtime and Host Integration Details

[Project home](README.EN.md) · [简体中文](RUNTIME-BEHAVIOR.md)

This page describes AI-Tidu9 runtime routing, host integration, and operational behavior.

The standalone Tidu ANPA service handles cross-workflow tool reuse. Its guide covers browser and desktop adapter setup, the paged tool index, and per-process concurrency. [ANPA shared tool library](./ANPA-EVOLUTION.EN.md#shared-tool-library)

## Native model integration

The Codex bridge forwards text, remote images, and local images through the official app-server input types and reuses the signed-in account's native reasoning, command, file, search, and tool capabilities. It no longer flattens multimodal input into a custom text prompt or appends an AI-Tidu9 summary to the answer. For text-only Cursor requests, ACP first confirms the configured model, then AI-Tidu9 maps it to the equivalent model exposed by the same official Agent CLI and executes its `stream-json` headless path in read-only `ask` mode to return native progress and token usage. Streaming answers forward the host’s text deltas. CLI token totals count fresh input, cache reads, cache writes, and output once each. Image requests retain the ACP multimodal path. Every host still publishes only capabilities verified through its own bridge protocol and fails explicitly for unsupported requests.

## Override the model source

Use these settings to override the default host model source. The same compatible API configuration applies to providers in China and elsewhere. See the [CLI reference](CLI-REFERENCE.EN.md) for built-in provider channels and their environment variables.

OpenAI-compatible service:

```bash
TIDU_PROVIDER=openai-compatible \
TIDU_PROVIDER_BASE_URL='https://<service>/v1' \
TIDU_PROVIDER_MODEL=gpt-4.1-mini \
TIDU_PROVIDER_API_KEY='<runtime-key>' \
tidu start
```

Local Ollama:

```bash
TIDU_PROVIDER=ollama \
TIDU_PROVIDER_MODEL=qwen3:8b \
tidu start
```

> [!IMPORTANT]
> Override-service keys are read only from the current process environment. They never enter SQLite, page responses, or logs. If no reusable host model or explicit provider override is available, inference returns `model_provider_not_configured` explicitly.

## Removal and retained state

Complete removal preserves host accounts, conversations, unrelated plugins and configuration, and custom database paths. The process mutex file contains no configuration or conversation data and remains in place to prevent concurrent processes from holding different locks.

## Compatible endpoints and inference paths

Generic clients use `/v1/models`, `/v1/chat/completions`, and `/v1/responses` on the same base URL. Ordinary inference uses a single-model fast path: policy and capability checks, dynamic routing, one model execution, and a response-completeness check. It does not add serial model calls merely to simulate collaboration. Use the full task flow or explicitly configured capability completion when goal decomposition, checkpoints, or independent business acceptance is required.

## Native events, usage, and session recovery

Chat Completions retains function calls, call IDs, arguments, and finish reasons. Responses delivers tool calls to the client after upstream completion is confirmed. It also retains failure, cancellation, and incomplete statuses along with reported text and token usage. Ollama accepts inline base64 image data URLs and explicitly rejects remote images and file paths.

A streaming request follows the caller's protocol and the selected host's native flow. Each host adapter dynamically translates public progress, answer, and terminal events from the capabilities it negotiates and the official events it actually receives. A newly introduced message phase is not rejected or dropped merely because an AI-Tidu9-local enum has not been updated. Generic OpenAI clients still receive the Responses or Chat Completions events they requested. When a Codex request declares tools, app-server `dynamicTools` produces real calls that are returned to the caller for native execution. Reads, searches, edits, and commands enter the native activity list, including in-progress command state, instead of being flattened into `reasoning`. Reasoning summaries and `commentary` messages retain their types and phases. AI-Tidu9 does not inject placeholder progress such as “Working on the request.” Successful and cancelled AI-Tidu9 turns show token usage, including cross-host image requests and their follow-ups. The chat footer shows input, output, and total tokens by actual host, with the overall total on the final line. Standard Responses usage and the per-model routing record also report usage. Official turns receive no AI-Tidu9 token text. Failed AI-Tidu9 Codex turns retain the official failed terminal and original upstream reason. When usage has been reported, the turn displays it as an incomplete Token total. Failures without usage keep the native error display. The native relay reads only bounded evidence from official session history and scopes recovery by each turn's Provider, restoring cancelled AI-Tidu9 commands, tokens, and elapsed time, along with reported usage from failed turns without changing Official turns. It creates no separate conversation database; continuation histories are created and managed by official APIs; reads are capped at the last 8 MiB with a single-file metadata cache. To retain turn ownership across relay restarts, it additionally stores only bounded thread IDs, turn IDs, Provider names, and model identifiers—never prompts, answers, tool content, or usage. Completion uses the standard terminal sequence for the active protocol. While waiting, AI-Tidu9 emits protocol heartbeats and imposes no local inference deadline. Cancelling a secondary still closes with a cancelled terminal. When a secondary fails before emitting public text, a tool call, or a progress event, routing removes that candidate and tries other eligible models, including the configured Official primary. Once public output has started, the stream retains its original failure terminal. If that primary lacks a capability assigned to the failed secondary, the gap is supplied as explicit limitation context rather than presented as completed work.

## Configuration Center and cross-host routing

The Configuration Center's Capability Completion section shows the effective switch, each host's preferred primary, cross-host secondary pool, company-published capabilities, cost evidence, observed performance, and recent routing records for local, personal, and enterprise runtimes. Open a host’s **Usage history**, then expand **Model calls** to see each invocation in order, including repeated calls to the same model. Each entry shows its role, capabilities, configured model, host-confirmed model, and token usage. Input includes cache reads and writes. Output includes reasoning. Missing receipts leave a partial subtotal or an unknown total. Codex, Cursor, Ollama, and compatible services share one Agent kernel but keep separate dynamic-routing policies. Every secondary must come from another host and execute through that host's Provider; it may fill a capability gap or execute a request when price-backed token use, verifiable privacy, observed latency, availability, or an explicit failure favors it. Unknown prices and quota data that is not integrated do not drive replacement.

## Managed Codex model and retries

The managed Codex model is labeled `AI-Tidu9`, while its local Provider is labeled `AI-Tidu9 (local)`. Request and stream retries retain Codex's native recovery behavior; AI-Tidu9 does not intercept a disconnect that the official host can recover.

## Model capabilities and multimodal routing

Primary and secondary models show only capabilities returned by their host model catalog and supported by AI-Tidu9's routing contract. Those verified capabilities are selected by default. Changing a model refreshes the capability list, and capabilities outside the current catalog are removed from older configurations; explicit user changes within the verified set persist exactly, including assigning no capability to a model. For an ordinary request with images, if the primary has a capability gap, routing prefers a single eligible secondary with all required capabilities selected. When image reading and writing are assigned to different models, only the visual step receives the images. Codex checks the permissions, project instructions, and environment already supplied by the host and omits verified duplicates. A dedicated reader extracts the facts needed for the answer. The writer receives those facts, the original text requirements and the requested output format. When the current primary configuration still matches the Codex model that requested the tools, results return to its native turn and reuse the image evidence. The same turn also receives new tool images and newly attached images. When the request history contains the original image and the subsequent draft, the writer can use that context to retitle or shorten the draft. On the Codex Responses endpoint, it can also reuse recently extracted facts omitted from the draft when the runtime can verify the original image, the delivered answer and the current model permissions. A new attachment, an explicit request to recheck the image, or a question about a visual detail missing from the draft calls for a fresh read. Every model call counts toward the token total. Text-only requests still call only the model assigned `text`. A zero-capability model is not called. If the union of primary and secondary assignments still cannot cover a request, routing fails closed before any model call. When a wizard step has unsaved changes, Save and continue saves first, and a failed save does not advance. Saving a draft still does not activate it. Global effort is shown only when the active host is Codex and the value is actually forwarded to that host. Other hosts do not expose an ineffective switch.

## Switching Codex modes

`tidu setup` prepares a rollback-safe AI-Tidu9 Codex configuration without leaving Official mode. AI-Tidu9 mode exposes only the AI-Tidu9 Agent, while Official mode exposes only official models. On macOS, only AI-Tidu9 mode registers a desktop launcher. Switching to Official mode or stopping the service normally restores the prior startup setting. Quit and reopen Codex to replace an already-running relay. While Codex is still running through the relay, continuation preserves the chat entry and context. AI-Tidu9 turns include AI-Tidu9 token statistics, Official turns do not, and completed turns are never rewritten. The relay uses official `thread/resume` overrides on older servers. When newer servers reject cross-Provider resume, it creates an official `thread/fork` continuation and persists an identifier-only mapping. Multiple relays refresh the mapping and serialize writes; a stale fork cannot replace a newer continuation. A corrupt index leaves initialization and account queries available; affected continuation requests fail explicitly and preserve the original file. Chat lists, history pages, cancellation, and relay restarts retain the same entry without rewriting official session files. While a thread is in AI-Tidu9 mode it retains an Official-compatible model alias, and only the Codex host-scoped AI-Tidu9 endpoint normalizes that alias to the current virtual model. Native retries and automatic compaction therefore survive switches in either direction, while other hosts and public OpenAI endpoints keep strict model validation. Cross-Provider continuation removes the previous Provider's private encrypted and compaction items, converts public reasoning summaries into reusable messages, and retains ordinary messages, images, and tool results so unverifiable ciphertext cannot block the next turn. Official mode retains the dormant AI-Tidu9 Provider definition; switching modes also repairs a missing definition from owned state or profile data so Official mode and historical chats remain loadable even after a missing state file or `config.toml`. Switching back restores the user's latest Official model, Provider, and model-catalog selection rather than the stale installation-time snapshot. Configuration selects exactly one host, company, or custom upstream. Company models are not separate Codex entries. The Services page shows either repository-development services or locally installed services for the current runtime shape, with status refresh and supported actions. AI-Tidu9 retains only its original installation baseline and latest rollback point.

## Explicit execution channels

Use `tidu channel run <channel>` for explicit dual-channel execution. `tidu` enters the AI-Tidu9 Agent kernel, while `codex` and `cursor` are dispatchable official host capabilities. CI can select `openai`, `deepseek`, `qwen`, `glm`, `kimi`, `doubao`, `hunyuan`, or `custom`. Hosts limited to connector protocols, including Cursor, still pass through the same policy, routing, execution lifecycle, and terminal checks instead of bypassing the kernel boundary.
