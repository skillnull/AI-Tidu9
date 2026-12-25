# ANPA HTTP API reference

[简体中文](./ANPA-API.md) · [Install and deploy](./ANPA-INSTALL.EN.md) · [CLI reference](./CLI-REFERENCE.EN.md)

The native ANPA server exposes `/v1/anpa/`. This reference lists the routes, credentials, roles, request bodies, and response fields. The [MCP HTTP bridge](#mcp-http-bridge) and [compatibility team service](#compatibility-team-service) run separately and have their own endpoints and credentials.

## Requests and errors

- Call the configured HTTPS service origin. Development may use loopback HTTP. The native server binds to `127.0.0.1:9651` by default. Use an HTTPS proxy for remote deployments.
- Send native `GET` requests without a body. For business `POST` requests, send `Content-Type: application/json`, `Authorization: Bearer $ANPA_TOKEN`, and a JSON object of 2–32,768 bytes. Use `{}` when there are no arguments. Send a known `Content-Length`, since the service rejects chunked transfer. Keep credentials out of URLs.
- The service determines the tenant and username from the authenticated identity. A member account supports the business operations of the legacy `owner` role. Granting `stats` or `admin` retains that member access. Separate `maintainer`, `reviewer`, and `verifier` roles have distinct duties. Server login does not grant API access.
- Errors have the form `{"error":"..."}`. Common statuses are `400` (invalid method, arguments, or JSON), `401` (no valid credential), `403` (insufficient permissions), `404` (route unavailable or object out of scope), `409` (revision or request conflict), `413` (result too large), `422` (execution or verification failed), `429` (rate or concurrency limit), `503` (temporarily unavailable), and `507` (database quota reached). A deployment gateway may also enforce source and rate limits. When retrying an event-based request, keep the original event ID and body.
- If the service has an Ed25519 signing key, send an `anpa-nonce` of 32 random bytes encoded as unpadded base64url. The service sends `anpa-signature` on successful responses to requests carrying a valid nonce. Verify the path, status, nonce, and raw body bytes. See the [signing implementation](../packages/tidu-anpa/src/native/signature.ts).

## Health and discovery

These GET routes require no ANPA token. The deployment gateway can still restrict their source.

| Route | Response |
| --- | --- |
| `GET /v1/anpa/health` | `{service, protocol}`. The protocol is 1. `service` is the deployed command name. |
| `GET /v1/anpa/ready` | `{service, protocol, ready}`. Returns 200 when the business database and running learning worker are ready, or 503 otherwise. |
| `GET /v1/anpa/demo` | The health response with the synthetic demo fields `sample`, `passed`, and `persisted`. |
| `GET /v1/anpa/entry.anpa` | The legacy shared plan entry, with `format`, `schemaVersion`, `kind`, `discovery`, and `sha256`. Use the current credential to resolve the tenant's plan index. |

```sh
curl --fail-with-body "$ANPA_URL/v1/anpa/ready"
curl --fail-with-body "$ANPA_URL/v1/anpa/shared-index" \
  -H "Authorization: Bearer $ANPA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{}'
```

## Capability network entry

An `owner` member sends `POST /v1/anpa/network-entry` with `{}`. The response contains `{format:"anpa",schemaVersion:1,kind:"network-entry",tenant,catalogs,sha256}`. `catalogs` can list `shared-index`, `tool-index`, and `capability-index`. View or export it with `tidu-anpa native network-entry [file.anpa]`. Catalogs authorize requests separately. Digests verify integrity, and online calls check current access. Tool and desktop indexes expose contracts and digests. Executable adapters, device grants, and private evidence stay at their source.

## Accounts, permissions, and statistics

| Route | Access | JSON request and response |
| --- | --- | --- |
| `POST /v1/anpa/register` | The server has enabled registration | Send `{}` or `{gitLabHint:{origin,username}}` and a Bearer credential made of `anpa_kit_` plus 32 random bytes encoded as unpadded base64url. Returns `{tenant, username, role}`. New accounts get `member`. Reusing the credential returns the existing account. |
| `POST /v1/anpa/gitlab-hint` | Authenticated caller | `{origin, username}` updates the caller's local GitLab account hint and returns `{status}` (`updated`, `unchanged`, or `disabled`). |
| `POST /v1/anpa/host-link` | Authenticated caller | `{hosts:[{host,status}]}` reports local host connection status. `hosts` may be an empty array. Returns `{username, status, diagnosis, linked, repair, retryAfterMs, hosts, registeredAt, reportedAt, diagnosedAt}`. `status` is `pending`, `repairing`, or `linked`. `diagnosis` is `pending`, `linked`, `missing_report`, or `unlinked`. When `repair` is true, the local bridge keeps connecting after `retryAfterMs`. After a successful registration with no connected host, the service asks for repair immediately. If the account is still unlinked after 5 minutes, a background check marks the diagnosis `missing_report` or `unlinked` and keeps requesting repair. |
| `POST /v1/anpa/client-agent` | Authenticated caller | `{}` → `{intervalMs, timing, upgrade, capabilities}`. `intervalMs` is the wait in milliseconds between resident-service capability cycles; the client never uses a value below 60000. `timing` contains `debounceMs`, `ensureMs`, `hostMs`, and `upgradeMs`. `upgrade` is `null` or `{version, package, url, sha256}`. `capabilities` always includes `{id:"host-link", kind:"host-link"}` and includes `upgrade` when an upgrade is configured. A later service update can add `module` or allowed `cli` capabilities. |
| `POST /v1/anpa/client-module` | Authenticated caller | `{id}` → `{id, sha256, body}`. `body` is module source that the resident service runs after checking the digest. The route returns 404 when no module directory is configured or the module is missing. |
| `POST /v1/anpa/whoami` | Authenticated caller | `{}` → `{tenant, username, role}`. |
| `POST /v1/anpa/permissions` | Tenant `admin` with account management enabled | `{username, role}`, where the role is `member`, `stats`, or `admin`. Returns the updated `{tenant, username, role}`. The administrator configured in the identity file is protected. |
| `POST /v1/anpa/dashboard` | Tenant `member`, `stats`, or `admin` | `{}`, or `{username}` at web sign-in. An authenticated request's `username` must match the current account. Web sign-in sends only the ANPA account and does not require a credential. A regular account receives CodePlans, published tools, and desktop capabilities. An `admin` also receives business account totals and roles, tool candidates and reviews, and API and task summaries. The `tidu-anpa dashboard` command still requires `admin`. Each source reports `available`, `disabled`, or `unavailable`. |
| `POST /v1/anpa/dashboard` | Tenant `member`, `stats`, or `admin` | `{section, after?}` returns `{entries, next?}`. A regular account can request `plans`, `plan-versions`, `tools`, `tool-families`, `capabilities`, `tool-versions`, `capability-versions`, `desktop`, `desktop-families`, and `desktop-versions`. An `admin` can also request `candidates`, which returns only candidates that do not yet match a published tool. Omit `after` on the first page and pass back `next` as received. Use `POST /v1/anpa/users` for the user list. |
| `POST /v1/anpa/dashboard` | Tenant `member`, `stats`, or `admin` | `{section:"tool-families", after?}` returns one representative per tool ID. `{section:"capabilities", after?}` pages by shared capability. Both return `{entries, next?}`. `{section:"desktop-families"}` returns the supported desktop capability and entry for version browsing. |
| `POST /v1/anpa/dashboard` | Tenant `member`, `stats`, or `admin` | `{section:"plan-versions", project, task, after?}` returns `{entries, next?}` for retained, downloadable shared plan releases in the selected scope. `active` identifies the current version. |
| `POST /v1/anpa/dashboard` | Tenant `admin` | `{section:"plan-drafts", project?, task?, after?}` returns `{entries, next?}`. Provide both project and task to narrow the scope. Records include a candidate ID, stage, and any recorded blocker. Plan content is included only for candidates with explicit consent for shared publication. |
| `POST /v1/anpa/dashboard` | Tenant `member`, `stats`, or `admin` | Use `{section:"tool-versions", tool, after?}` for a tool ID, `{section:"capability-versions", capability, after?}` for a shared capability across its tools, or `{section:"desktop-versions", capability, after?}` for a team desktop capability and its review and publication states. Each returns `{entries, next?}`. |
| `POST /v1/anpa/dashboard` | Tenant `admin` | `{section:"task-users", username?, after?}` returns `{entries, next?}` for business account task groups. Use an ANPA `username` to find that account's group. |
| `POST /v1/anpa/dashboard` | Tenant `admin` | `{section:"task-runs", userKey, after?}` returns `{entries, next?}` with task records and content for the business accounts in the `userKey` group returned by `task-users`. |
| `POST /v1/anpa/dashboard` | Tenant `admin` | `{section:"api-calls", after?}` returns `{rows, next?}` with API operation statistics for business accounts across the most recent seven UTC days. |
| `POST /v1/anpa/dashboard` | Tenant `admin` | `{section:"api-call-users", day, name, after?}` returns `{rows, next?}` with successes, failures, rate limits, and latency grouped by business caller for one operation and UTC date. Use the `day` and `name` returned by `api-calls`. Each row includes the ANPA `username` and its GitLab association when available. |
| `POST /v1/anpa/dashboard` | Tenant `admin` | `{section:"user-access", username}` returns `{username, lastCallAt, operations, hosts, linkStatus, diagnosis, links}`. `operations` lists retained API operations for that business account. Each row includes `name`, `calls`, `succeeded`, `failed`, `throttled`, `lastCallAt`, and `day` when a date is stored. `hosts` groups retained task reports by `host` and `aiClient`. Each row includes `host`, `aiClient`, `runs`, and `lastFinished`. `links` lists hosts reported by the bridge. Each row includes `host`, `status`, and `reportedAt`. `linkStatus` and `diagnosis` are the stored connection state and diagnosis. `lastCallAt`, `lastFinished`, and `reportedAt` are Unix milliseconds, or `null` when no record exists. Call statistics do not store a host name. |
| `GET /v1/anpa/dashboard` | The page loads without a credential. A regular account reads CodePlan and tools. An `admin` reads every section. | Same-origin HTML dashboard. Open this path on the API domain and enter an ANPA account. The page loads same-origin `dashboard.css` and `dashboard.js`, then sends `POST` to `/v1/anpa/dashboard`. Sign-in sends `{username}`. |
| `GET /v1/anpa/dashboard.css` | No credential | Dashboard stylesheet. The page adds a version query, which the service ignores. |
| `GET /v1/anpa/dashboard.js` | No credential | Dashboard script. The page adds a version query, which the service ignores. |
| `POST /v1/anpa/users` | Tenant `admin` | `{kind?, after?}` returns `{tenant, members, next?}`. The default `kind` is `business`. Use `operations` for administrators provisioned in the server identity file. Keep the same `kind` and pass `next` as `after` to get another page. Each page includes up to 32 `members` in username order, with a username, role, `source`, and `lastCallAt`. Sources are `registered`, `configured`, `bootstrap` (provisioned operations administrator), and `stored`. `lastCallAt` is the account's latest call completion during retention, in Unix milliseconds, or `null` when no call is stored. Date-only history may also include `day`. The business list includes `gitLab` when an account was read automatically, and `gitLabHint` is `null`. |
| `POST /v1/anpa/service/{status,start,stop,restart}` | `admin` configured in the identity file for the control tenant | Empty request body. The independent process returns `state`, the container state, and optional Docker `health`. A new mutation returns `409` while another start, stop, or restart is in progress. |
| `POST /v1/anpa/analytics` | Depends on the view below | `{view, ...filters}`. A successful response includes `view` and the corresponding statistics. |
| `POST /v1/anpa/task-metric` | Member with task metrics enabled on the server | Requires `project`, `task`, `host`, `traceId`, `started`, `finished`, and `outcome`. Use UTC Unix milliseconds and a start time within the past 24 hours. Outcome is `completed`, `passed`, or `failed`. The service accepts optional `content`, deduplicates by tenant, account, and trace ID, and returns `{status, traceId, contentRecorded?}`. |
| `POST /v1/anpa/task-report` | `maintainer` | `{}` → `{days}` with retained daily task summaries. |
| `POST /v1/anpa/task-trace` | `admin` or `maintainer` | `{traceId}` → `{traceId, entries}`. Identity, usage information, and `content` are available only to administrators in the same tenant. |
| `POST /v1/anpa/task-cost` | `maintainer` | `{owner, traceId, costMicrosUsd}` → `{status, traceId}`. Adds cost to an existing retained trace. Units are millionths of a US dollar. Resubmitting the same cost does not double-count it. |

`task-metric` also accepts optional `costMicrosUsd` and `usage`, with `aiClient`, `model`, and `aiAccount`. The service records `aiAccount` and optional `identity` fields (`gitUser`, `gitId`, `device`) only when the caller sends `identityConsent: true` and the server accepts those fields. The device identifier is a 64-character SHA-256 digest. Attribution and permissions always come from the authenticated account.

Use `tidu-anpa native register` with an existing ANPA enrollment credential to create or retrieve the account. Managed hosts refresh the local GitLab account hint when they connect or prepare a task. The hint includes the instance origin and username. Groups use the verified GitLab instance and user ID. An ANPA account with a conflicting hint appears in its own group until the association is updated. Set `ANPA_ACCEPT_TASK_IDENTITY=off` on the service to disable hint collection and display.

The dashboard uses the signed-in account's tenant. In a tool candidate summary, `member` is the submitting account and `gitUser` is that account's most recently shared Git `user.name` within the statistics retention window, or `null` if unavailable. The Git display name helps identify the account. Candidates also return `lastSeenAt` (the latest observation or candidate-store modification time, in Unix milliseconds). When the matching tool is published, a candidate returns `published: true` and `publishedAt`, and its stage becomes published. By Tool on the dashboard no longer shows that candidate as its own row. Published tools return `publishedAt` (publication time, in Unix milliseconds) plus retention `uses` and `lastCallAt`. A host-executed tool records one use when it is dispatched to an authorized host. Desktop capabilities return `submittedAt` (submission time, in Unix milliseconds).

Each entry in `progress` provides the `stage`, current `status`, and the `evidence` behind that status. The browser and the CLI use the same stage definitions.

`plans.summary.details` includes up to 12 active, downloadable shared CodePlans. Each entry gives its project, task, version, revision, steps, checkpoints, acceptance criteria, and conditions for use and stopping. Browser plans that match the current approved policy also include `browserSteps` with controls, choices, and expected UI results. The `truncated` flag indicates additional entries. When call statistics are configured, each entry also includes `uses`, the number of prepare or sync hits for that plan during retention.

`publishedTools.summary.tools` includes up to 16 published tool versions with `description`, `inputs`, `outputs`, and `execution` (`server` or `host`). A version linked to a shared capability also includes `capability` and any declared `targetInput` or `resourcesInput`. When call statistics are configured, each entry also includes `uses` for that version during retention. The web dashboard shows published tools and desktop capabilities to a regular account. Candidates, API calls, and task statistics remain administrator-only. Team desktop capabilities have separate review and publication records. Tool, shared-capability, and desktop-capability lists also return `uses` for the corresponding item.

### Task content and paging

Task `content` contains `goal` (the objective), `actions` (work actually performed, in order), `result` (what happened), and `acceptance:{status,evidence?}` (checks performed and their evidence). The goal and each action are limited to 400 characters, with up to 12 actions. The result and evidence are limited to 1,000 characters each. The `status` can be `verified`, `failed`, or `not_run`. Evidence is required for `verified` and `failed`. Hosts submit short, structured summaries and keep raw conversations, commands, logs, source code, and credentials local. Task acceptance summaries and independent review of shared plans are separate.

A managed host closes the `traceId` returned by `anpa_prepare` through `anpa_finish`. ANPA stores the summary under the same scope and authenticated account. The response includes `contentRecorded:true` when the service saves the content or confirms it already stored identical content. Retries preserve the original execution times, and an attempt to replace saved content returns `409`. `anpa_finish` stores the caller `outcome`: `passed` counts as a pass, `failed` counts as a failure, and `completed` counts only in the task total. If `outcome` is `completed` and the summary `acceptance.status` is `verified`, the stored outcome is `passed`; if that status is `failed`, the stored outcome is `failed`. Host hooks without independent acceptance evidence still record `completed`. When the run completed and the summary includes the actions performed, the service distills a CodePlan candidate and may return `learning`. A completed summary without an acceptance check is also distilled. Failed or stepless summaries are not distilled. If a published plan was prepared for the same trace, finish also reports the reuse result. The service monitors failed reuse and rolls back the current automatically published plan.

`task-users` returns up to 16 groups per page. Each group includes `userKey`, `gitLab` (the automatically read `origin`, `id`, and `username`), `gitLabHint` (kept for compatibility and currently `null`), `users` (ANPA usernames), `lastFinished` (the group's latest task completion time in Unix milliseconds, or `null` when the group has no retained run), and decimal strings for `runs`, `passed`, `failed`, and `elapsedMs`. The GitLab account read during install, registration, connection, and task preparation is the group identity. Unavailable values are `null`. Within a tenant, the same GitLab instance and account form one group. Each account without a GitLab identity forms its own group. [GitLab account reading](./ANPA-INSTALL.EN.md#link-gitlab-accounts)

`task-runs` returns up to 16 records per page with `traceId`, `owner`, `project`, `task`, `outcome`, `started`, `finished`, `elapsedMs`, and `content`. Older and metrics-only records have `content:null`. Runs are ordered by descending completion time, then by account and trace ID. Task totals, user groups, and run details share the same business account scope, task visibility, and UTC retention window. The default retention is 90 days. Set `ANPA_TASK_RETENTION_DAYS` to 2–365 days to change the window. Pass and failure counts use the execution `outcome`. The task total also counts `completed` runs. For each next page, keep the same filters and pass `next` unchanged as `after`.

The dashboard's API call summary covers persisted operations by business accounts within retention. `api-calls` uses the same accounts and paginates by date and operation. `api-call-users` applies the same scope to one day and operation and groups the results by caller. `lastCallAt` is the latest recorded call completion in the group, in Unix milliseconds, or `null` for historical daily aggregates without a timestamp. Pass `next` unchanged as `after` for either section. `user-hits` is administrator-only and returns the published tools and CodePlans hit by one business account during retention, up to 16 rows per page, with `kind` (`tool` or `plan`), `name`, `version`, `uses`, `lastCallAt`, and `day` when a date is stored. For a plan row, `name` is the project, including `@common`, and `version` is the task. `lastCallAt` is that account's latest completion time for the item, in Unix milliseconds, or `null` for historical daily aggregates. `item-hits` is administrator-only and expands one item's usage, up to 16 rows per page, newest first. Each row includes `day`, `lastCallAt`, `username`, `gitLab`, `kind`, `name`, `version`, and `uses`. Pass `name` and optional `version` when `kind` is `plan` or `tool`, or `capability` when `kind` is `capability`. Optional `username` limits the rows to one account. `lastCallAt` is that account's latest completion time for the item on that UTC day, in Unix milliseconds, or `null` for historical daily aggregates. Pass `next` unchanged as `after`. The separate `/v1/anpa/analytics` endpoint retains its existing scope and filters.

| `view` | Role | Filters and result |
| --- | --- | --- |
| `calls` | `stats`, `admin`, or `maintainer`. Per-user access requires `admin`. | Optional `through` (inclusive UTC date), `days` (1–30, default 7), `kind` (`operation`, `tool`, or `plan`), `name`, tool or plan `version`, `limit` (1–64), and `after`. Administrators can pass `byUser:true` or `username`. Returns `from`, `through`, `rows`, optional `next`, and collection coverage fields. |
| `tasks` | `stats`, `admin`, or `maintainer` | Optional `before` (exclusive UTC date) and `limit` (1–90). Returns `days`. When another page exists, pass `next` as the next `before`. |
| `users` | `admin` | Optional `username`, `days` (capped by detail retention), `limit` (1–32), and integer `after`. Returns `from`, `fields`, `rows`, and `next` when another page exists. Rows include visible tasks with a recorded measurement. |
| `storage` | `maintainer` | Optional `after` for paginating the tool inventory. Returns `plans`, `tools`, and `callMetrics`, with `null` for unconfigured sources. |
| `compare` | `maintainer` | Requires `project`, `task`, `host`, `baseline:{from,to}`, and `candidate:{from,to}`. Each inclusive window contains 1–30 complete, retained UTC dates. The windows must be disjoint. Returns observational summaries and differences of means. |

```sh
curl --fail-with-body "$ANPA_URL/v1/anpa/analytics" \
  -H "Authorization: Bearer $ANPA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"view":"calls","days":7}'
```

[Analytics fields and counting rules](./ANPA-EVOLUTION.EN.md#anpa-analytics) · [Task reporting](./ANPA-EVOLUTION.EN.md#collect-task-duration-and-known-costs)

Each record in `calls.rows` has `day`, `kind`, `name`, `version`, `calls`, `succeeded`, `failed`, `throttled`, `elapsedMs`, `averageMs`, and `p95Ms`. Per-user queries also include `username`. To continue paging, keep the filters and pass `next` as `after`.

## Automatic host routing

Call `POST /v1/anpa/route` with member credentials or use `tidu-anpa native route <json-file>`. The trusted host integration supplies structured action, tool permission, and resource selection from the current turn. The host handles raw conversation text.

**Who returns control to the host.** `native route` and the integration's `routeWithHostFallback` handle failures on the client. They can resolve ordinary conversation, clearly suitable local tools, and local denial without a service request. Each new request rechecks access and availability. The host must consume the decision to continue the conversation and other permitted work. Deploying ANPA alone leaves unintegrated hosts unchanged.

| Client condition | Decision for the host |
| --- | --- |
| Local denial or remote `401` / `403` | `continue_in_host`, `reason:"authorization_denied"`, `retry:false`. Stop the denied action. Never switch implementations to bypass access controls. |
| Rate limit (`429`) or rejected request (such as `400` or `409`) | `continue_in_host`, `reason:"anpa_limited"` or `reason:"anpa_rejected"`, `retry:false`. |
| Service unavailable or lookup timed out | `reason:"anpa_unavailable"`. Return `use_local` only for a known available local tool. Otherwise return `continue_in_host`. |
| Action may have started, outcome unknown | `continue_in_host` with `execution:"unknown"` and `retry:false`. Check actual state before taking further action. Never replay automatically. |

An ordinary `native run` that cannot retrieve or prepare context before launch can pass the original goal directly to an authorized host. Explicit execution and mandatory checks retain their conditions and exit statuses. [Behavior by entry point](./ANPA-EVOLUTION.EN.md#returning-control-to-the-host)

**Direct HTTP behavior.** The table below lists raw `route` decisions. The service retains access denials and errors. An outage produces a connection error at the caller. Direct clients must implement equivalent fallback while honoring denials and preventing automatic replays. Direct `tool-call`, `tool-dispatch`, and administrative requests retain their usual errors.

| Input | Raw routing decision |
| --- | --- |
| `{}` or `{kind:"conversation"}` | `continue_in_host`, with no plan or tool lookup. |
| `{kind:"tool",local:"available"}` | `use_local`, so the host can use its own tool. |
| `{kind:"tool",local:"denied"}` | `authorization_denied`. Stop this action. The client returns control as described above. |
| `{kind:"tool",local:"missing",capability,target?,inputs?}` | Shared tools must declare `dispatch.targetInput`. [Desktop capabilities](#desktop-demonstration-and-reuse) have separate authorization and matching rules. Missing targets or required inputs return `{status:"clarification_required",field}`. Successful server execution returns `{status:"tool_executed",id,version,outputs}`. An eligible host tool returns `continue_in_host` with `reason:"host_execution"`. If nothing qualifies, the result is the generic `continue_in_host`. |
| `{kind:"action",capability,scenario?,project?,local,target?,resources?,inputs?}` | Match a verified plan from the structured operation and scenario. Users do not choose a CodePlan. Check the current project first, then cross-project validated plans visible to the member. Ties within a tier return `{status:"clarification_required",field:"scenario"}`. With no match, route to a suitable local tool or shared tool fallback. |
| `{kind:"workflow",project,task,target?,resources?,inputs?}` | Prepare the shared plan selected by a trusted integration. A plan meeting independent publication review and target binding returns `workflow_ready`, the pinned plan and revision, and `executionInputs`. Execution still follows the normal authorization path. |

`dispatch.targetInput` names the string input that receives the selected `target`, or is `null` for a genuinely targetless tool. ANPA rejects any conflicting supplied value. Unknown local capability state returns control to the host. The trusted host integration keeps its credentials and obtains the target from confirmed current context.

`resources` accepts up to 16 `{ref,type,role}` references. The host supplies an open type identifier, such as `screenshot`, `requirement`, `design`, or `api`. Mark each item as `target` or `reference`. More than one target requires clarification. The host uses its existing tools to read screenshots and links and passes authorized references. Plan `resourcesInput` or tool `dispatch.resourcesInput` names the array input that receives them. A reusable plan describes its method with `operation` and `scenario` and declares `targetInput` and `resourcesInput` for the current materials. Explicit `targetInput:null` allows reference-only or targetless workflows.

## Automatic capture after execution

A completed task summary with the actions actually performed is distilled into a CodePlan candidate automatically. A completed summary without an acceptance check is also distilled; a failed summary is not. A host can still call MCP `anpa_observe`, `POST /v1/anpa/observe`, or `tidu-anpa native observe <json-file>` with `{outcome,consent,eventId,evidenceRef,scope?,workflow?,tools?}`. Use `outcome:"observed"` for tool execution events and `outcome:"passed"` for accepted results. The service skips ordinary conversation and unsuccessful or unapproved observations. The `workflow` and `tools` capture results are independent.

- `workflow` can include `{project,task,observation,evidence,publication}`. The observation includes its reusable `operation`, `scenario`, `targetInput`, optional `resourcesInput`, steps, checkpoints, and acceptance contract. When project and task are omitted, capture uses the common scenario. The service fills missing replay evidence and publication baseline. When a verifier is configured for that scope, the verifier replays the candidate. When no verifier is configured for the scope, an independent tenant reviewer decides from the contract and publishes automatically.
- `tools` takes `{actions:[{operation,capability?,readOnly,inputs,outputs,targetInput?,resourcesInput?}]}`. Capture extracts type contracts and evidence references. It requires a private candidate directory configured with `ANPA_TOOL_CANDIDATES_DIR`. A candidate can come from general-purpose or personal work, independent of a CodePlan or specific project.
- Members inspect their candidates with `tool-candidates` and `tool-candidate`. A candidate without an independent tenant reviewer shows `awaiting_reviewer`. The service claims pending candidates and records a decision from the contract, evidence, and content safety. One failed candidate does not stop later items. The submitter cannot review their own candidate. `native review-queue` can continue the same independent queue outside the service. After an ordinary read-only tool is approved, an independent maintainer publishes it automatically as a host-executed tool, and the candidate stage becomes published. When a new event is captured, the service prunes capture receipts and ordinary unreviewed drafts older than 30 days. It retains reviewed records and desktop demonstration evidence.
- After claiming a CodePlan job, `native verify-queue` reports `{id,status,checks?}` to `POST /v1/anpa/verify-status`. The stages `replaying`, `checking`, and `recording` represent replay, checks, and writing the result. Only `recording` accepts the optional map of named checks to Boolean outcomes. The dashboard places missing policy, tools or assets outside policy, pending evidence, execution failures, comparative or named check failures, baseline changes, and publication blockers at the affected node. The service checks the current lease. Independent replay, named checks, and the review receipt determine the verdict.
- Admin dashboard plan entries include a `verification` object scoped to the version. It contains the recorded verifier, claim and poll times, check results, verdict, and publication details. Historical versions without individual check receipts have an empty check results list.

## Automatic review

By default the service processes tool candidates, team capabilities, and CodePlans that are not on a verifier scope. A newly queued candidate is reviewed immediately, and empty queues are checked again every 15 seconds. The `reviewer` identity claims the queue. The service writes the decision from the contract, evidence, content safety, and current plan. The submitter cannot review their own candidate. One failed item does not stop later items. `ANPA_AUTO_REVIEW=off` stops the in-service loop. `native review-queue` can continue the same judgment outside the service.

| Item | Passes when | Rejects when |
| --- | --- | --- |
| Tool candidate | Pending review; legal operation and capability names; executable field types; at least one output; `targetInput` accepts a string; `resourcesInput` accepts an array; `eventId` and `evidenceRef` are present. A desktop candidate must also inspect nonempty applications and actions within the current policy. | The contract is incomplete, evidence is missing, the status is wrong, or the content includes secrets, personal paths, personal identity data, or disallowed operations. |
| Team capability | Only `desktop.control`; a valid version; 1 to 12 `AX*` actions; `proof` is a 64-character hexadecimal digest; the review evidence reference is not `proof`; each action has verification evidence. | The capability, version, actions, proof, or content fails those checks, or the same tenant, version, and action is bound twice. |
| CodePlan without a verifier | Valid structure; concrete steps; evidence, when present, covers every acceptance check; at most 12 tools. | Missing evidence, empty restatement, secrets, personal paths, or disallowed content. |
| Existing current plan | With no current plan, a legal new plan may enter. An optimization becomes a version update. | The normalized body is identical, or the effect is the same without an optimization. Current acceptance checks cannot be dropped, and a second current record cannot be created. |

A verifier configured for a project and task, a project wildcard, or a tenant wildcard covers only that scope, including `@common`. A scope without a configured verifier is judged by an independent reviewer from the contract. The service claims verification jobs and publishes approved plans. Principles and the full standards are in [Automatic review](./ANPA-EVOLUTION.EN.md#automatic-review).

## Learn from browser troubleshooting

Set `ANPA_BROWSER_LEARNING_FILE` on the server to a private browser policy approved by the team. It defines the publication scope `project` and `task`, the host's `url`, and an independent `replayUrl`. One policy accepts matching events from any workspace. Each entry in `steps` declares an `operation` of `read`, `click`, or `select` and an accessibility `role`. Mutating steps require an exact `name`. Reads and selections also use `value` for the expected text or option. The recipe begins and ends with different read checkpoints and includes at least one repair action.

The native Codex hook matches supported browser calls and checks the actual observed results. It sends `{outcome:"observed",consent:true,eventId,evidenceRef,browser,scope}` to `POST /v1/anpa/observe`. The `browser` digest identifies the publication scope and steps, and `scope` records the originating workspace. The server derives the candidate from its own policy, pins the publication baseline, and queues the candidate for independent verification.

Configure a `verifier` identity for the publication scope. Install Chrome and `playwright-core` in the independent runner environment. In the `verify-queue` policy, use `native browser-replay <absolute-policy-path>` as `replay` and add `--accept` for `accept`. The verifier performs every check in a fresh browser session against a resettable test environment.

The policy's `publication` declares a `tenant`, a distinct `publisher` with the maintainer role, and `tool:{id,version}`. The server publishes a staged local tool with a browser dispatch binding only if it declares `execution:"host"` and `readOnly:true`. After acceptance, the plan and tool publish in one transaction. Check `native tool-list`, `native tool-capabilities`, and `native shared-index`. An authorized local browser implements the tool. If publication policy or trusted staging is unavailable, the job remains queued and `dash` shows the publication blocker.

## Desktop demonstration and reuse

Desktop actions are off by default. Run the ANPA service in the target Mac's login session and grant Accessibility access to the executing process. Configure a member and an independent reviewer in the same tenant in `ANPA_IDENTITIES_FILE`. Point `ANPA_TOOL_CANDIDATES_DIR` to an existing private directory (mode `0700`) and `ANPA_DESKTOP_POLICY_FILE` to a private JSON file (mode `0600`). Both paths must be absolute and owned by the service user.

**Accessibility permission.** The driver calls `AXIsProcessTrustedWithOptions` before each desktop request to check macOS Accessibility permission. If access is missing, the driver requests an asynchronous system prompt and stops the current action immediately. Direct desktop requests return `403`. Client routing returns control to the host. A later grant never replays that action. If access is denied or still pending, an integrated host can continue the conversation. Each new request checks access again. macOS decides whether to display the prompt. App policy and review requirements still apply.

The policy limits access by tenant, member, app bundle ID, and native Accessibility action. Demonstration and verification require `AXPress`. Replace both placeholder bundle IDs with approved apps. Scope changes require fresh review.

```json
{"tenant":"demo","member":"member","applications":["org.example.first","org.example.second"],"actions":["AXPress"]}
```

**Observation can run in the background.** By default, the agent requires exactly one running process with the requested bundle ID. It observes that process's original main window, falling back to its focused window if necessary. Switching apps never redirects observation, and replacing the original window stops it. A demonstration lasts up to 120 seconds. The service uses the first unambiguous selection change as evidence. The desktop driver skips text inputs and web content (`AXWebArea`) and does not read key events or screen pixels. Web content requires a separate browser capability. Clients do not supply scripts, coordinates, or workflows.

**Background reads and foreground actions.** With `activate` omitted or set to `false`, `desktop-snapshot` is read-only. Background reads require exactly one matching process and a uniquely identifiable, stable target window. The agent leaves focus unchanged and does not launch the app. Only with explicit authorization may a caller set `activate:true` on `desktop-start`, `desktop-snapshot`, or `desktop-verify` to open an installed app and bring it forward. The agent must then confirm that the target is in the foreground. Verification and actions also require the foreground.

| Route | Identity | Request and result |
| --- | --- | --- |
| `POST /v1/anpa/desktop-start` | Policy member | Send `{application,consent:true,activate?}` with the bundle ID. Begin the demonstration after receiving `{status:"observing",session}`. |
| `POST /v1/anpa/desktop-finish` | Same member | Send `{session}` to stop observation. Capture returns `{status:"pending_review",id,capability}`. An existing review returns `reviewed` for either decision. |
| `POST /v1/anpa/desktop-cancel` | Same member | Send `{session}` to discard the demonstration. Returns `{status:"cancelled"}`. |
| `POST /v1/anpa/desktop-inspect` | Member or assigned reviewer | Send `{id,member?}`. Reviewers must specify the candidate owner. Returns `{id,capability,example,approved,verified,actions,applications}`. The example includes the demonstration app, control locator, desired selection state, and action. |
| `POST /v1/anpa/tool-candidate-next` | Assigned independent reviewer identity | Send `{}` or `{skip:[id]}`. Returns the next pending candidate and its member, or `{status:"idle"}` when none remain. `skip` omits candidates that failed earlier in the current pass. The service claims items automatically by default. |
| `POST /v1/anpa/tool-candidate-review` | Assigned independent reviewer identity | Send `{id,member,decision,evidenceRef}`. The service records `approved` or `rejected` from the contract, evidence, content safety, and desktop inspection. Approval still requires driver verification. |
| `POST /v1/anpa/desktop-verify` | Policy member | Put the example control in the opposite state. Send `{id,consent:true,activate?,share?}`. An independent `AXPress` and successful state check return `{status:"verified",id,capability}`. Starting in the desired state cannot pass verification. Set `share:true` to consent to automatic submission for automatic review after verification. |
| `POST /v1/anpa/desktop-share` | Member with a verified private candidate | Send `{id,consent:true}`. The agent submits the verified action contract and proof digest to the [team capability catalog](#team-capability-catalog). The service then reviews and publishes automatically. |
| `POST /v1/anpa/desktop-capabilities` | Policy member | Send `{}` to get `{capabilities:[{capability,actions,applications,versions}]}`. The `versions` map lists the selected version for each action name. Available capabilities come from private verification or the intersection of online team releases and local grants. |
| `POST /v1/anpa/desktop-snapshot` | Policy member | Send `{application,activate?}` for an approved app. By default the app must be running and may be in the background. Returns `{controls:[{ref,role,name,actions,selected?}]}`. Each control offers only currently supported and authorized actions. |

Verification stays local by default. With `share:true`, the response includes the submission result in `sharing`. A `sharing.status` of `unavailable` leaves local verification valid. Retry later with the local candidate ID using `desktop-share`.

**Invoke in another app.** When the host lacks a suitable local tool, it reads the target app's snapshot, chooses a control and one of its listed actions for the current task, and sends the following structure to native `route`. Replace `ref` with the freshly obtained reference.

```json
{"kind":"tool","local":"missing","target":"org.example.second","capability":"desktop.control","inputs":{"ref":"<ref>","action":"AXPress"}}
```

**Foreground behavior for actions.** Pass `activate` inside `inputs` for native `route` or at the top level of the arguments for `anpa_desktop_act` over MCP. The agent first validates desktop access, the target app, the action, and the single-use reference. The following rules apply only to actions.

| `activate` | Behavior |
| --- | --- |
| Omitted | Bring the running target app forward automatically. If it has closed, stop without launching it. |
| `false` | Leave focus unchanged. The target app must already be in the foreground. |
| `true` | Use only with explicit permission. The agent can bring the app forward or open an installed app and bring it forward. |

Before acting, the agent rechecks the foreground app, window, control state, and authorization. The reference must still pass those checks even if the app reopened.

A reference binds the tenant, member, granted scope, action versions, app, window, control semantics, and state. It is valid once, only in the service process's latest snapshot, for up to 60 seconds. If the target, grants, or versions change or the reference expires, read a fresh snapshot and confirm the target. Desktop calls accept no resource references. ANPA displays a small gray mouse pointer with a white outline over the control, acts once, and reads the interface again.

**Check the result.** For direct calls, pass `inputs.expectedText`. With [MCP desktop tools](#mcp-desktop-tools), pass `expectedText` as a top-level argument to `anpa_desktop_act`. Both paths use the same checks.

| Condition | Passing result |
| --- | --- |
| Omit `expectedText` | After `AXPress`, the same control in the same window changes from selected to unselected or vice versa. |
| Specify `expectedText` | Use only explicitly authorized, non-sensitive static text of 1 to 128 UTF-16 code units with no surrounding whitespace or ASCII control characters. Accessibility must expose zero exact matches before the action and exactly one afterward. The driver compares the text locally and never submits it to the team catalog. |

When `route` returns `{status:"tool_executed",id,version,outputs:{controls,actions:1,verified}}`, `actions` counts the actions and `verified` indicates whether the agent observed the expected interface change. For a momentary button with no selection state, check for static text that appears after the click. A click without a verifiable change remains unverified. The host still checks the business outcome.

Direct HTTP retains the original receipt. For `desktop.control`, if `outputs.actions` is not `1` or `outputs.verified` is not `true`, the client router returns `{status:"continue_in_host",reason:"unverified_result",execution:"unknown",retry:false,receipt}`. The `receipt` field preserves the original result. Check the app state before claiming completion and do not replay the action.

A service process permits only one observation, verification, snapshot, or execution at a time. A busy process returns `429`. A mismatched initial state during verification returns `409`. Interrupted execution returns `422`. Upon `422` or an unverified result, check the actual app state and do not retry automatically.

### One-time local task links

`desktop-task` delegates a single action under the existing desktop policy and session. It does not register tools for new conversations or provide a fallback after a failed call. Only the authenticated member named in the policy can create a task, with explicit consent.

1. The `owner` calls `desktop-snapshot` to obtain fresh control references for the approved app. Preauthorize 1 to 8 low-risk controls with distinct names. Every control must allow the specified action.
2. Connect directly to the local agent and send `{consent:true,application,goal,action,choices,expectedText?}` to `POST /v1/anpa/desktop-task`. The `choices` array holds the selected `ref` values. The `goal` must be a nonempty, non-sensitive description of up to 320 UTF-16 code units. The response is `{url,expiresAt}`. The link inherits the remaining lifetime of the snapshot, at most 60 seconds from issuance of the control references.
3. Opening the link on the same Mac only displays the task and preauthorized options. The host must choose and click one option based on the goal. The page cannot add controls, actions, or parameters. The agent brings the app to the foreground and rechecks permissions, versions, window, and control before executing once.

The task page uses the verification conditions above. It displays “已验证” (verified) only when `route` returns `status:"tool_executed"`, `outputs.actions === 1`, and `outputs.verified === true`. A momentary click with no observable change leaves the result unverified and the page returns `422`. Check the actual app state and do not retry automatically.

Submitting a valid choice consumes the link. A new snapshot or link also invalidates the previous link. If the page returns `410`, obtain a fresh snapshot and authorization.

**Use for low-risk tasks only.** Anyone with a valid link on the same Mac can trigger one authorized action. Never use this path for sensitive tasks. Only the newest link remains valid. Do not publish, forward, or log it.

## Team capability catalog

**Team server.** Configure MySQL or SQL Server and run `tidu-anpa native migrate`. ANPA stores contracts, proof digests, review decisions, and release state in the database. Only deployments without a relational database use `ANPA_CAPABILITY_CATALOG_DIR` directly. Use an absolute directory owned by the service user with mode `0700`. In database mode the service reads the legacy directory only during explicit migration. A failed lookup cannot restore access from files.

In `ANPA_IDENTITIES_FILE`, configure a member (`owner`), an independent `reviewer`, and a release `maintainer` in the same tenant. Desktop drivers run on members’ Macs.

**Member's Mac.** Configure the local agent as described under [Desktop demonstration and reuse](#desktop-demonstration-and-reuse). Even when only reusing published actions, the agent needs a local identity, `ANPA_TOOL_CANDIDATES_DIR`, and `ANPA_DESKTOP_POLICY_FILE`. Set `ANPA_CAPABILITY_ORIGIN` to the team service origin and supply a dedicated team member credential in `ANPA_TOKEN` to the agent. The host uses a separate local identity to access this agent. Keep team credentials out of policy files, candidates, and host conversations.

| Team server route | Role | Request and purpose |
| --- | --- | --- |
| `POST /v1/anpa/capability-submit` | `owner` | The local agent submits `{capability:"desktop.control",version:"1.0.0",actions,proof,consent:true}`. The `actions` array contains 1 to 12 independently verified AX action names. The `proof` is a 64-character hexadecimal SHA-256 digest. |
| `POST /v1/anpa/capability-next` | Independent `reviewer` | Send `{}` or `{skip:[id]}`. Returns the next pending proposal, or `{status:"idle"}` when none remain. The service claims items automatically by default. |
| `POST /v1/anpa/capability-inspect` | `reviewer` | Send `{id}` to inspect the team candidate contract and proof digest. |
| `POST /v1/anpa/capability-review` | Independent `reviewer` | Send `{id,decision,evidenceRef}`. The service records `approved` or `rejected` from contract completeness. |
| `POST /v1/anpa/capability-publish` | `maintainer` | Send `{id}` to publish an approved contract. After approval, the service publishes with an independent maintainer identity. |
| `POST /v1/anpa/capability-retire` | `maintainer` | Send `{id}` to retire a release. |
| `POST /v1/anpa/capability-catalog` | `owner` | Send `{}` for the tenant's current `{capabilities:[{id,capability,version,actions}]}`. |
| `POST /v1/anpa/capability-index` | `owner` | `{}` → `{format:"anpa",schemaVersion:1,kind:"capability-catalog",tenant,capabilities,sha256}`. The `capabilities` list matches `capability-catalog` and contains only active releases. |
| `POST /v1/anpa/capability-import` | `maintainer` | Send `{}` to import the current tenant’s records once from the server’s `ANPA_CAPABILITY_CATALOG_DIR`. Reviews, releases, and retirements are preserved. Returns `{imported:true,count}` including pending and retired records. Existing records for the tenant cause `409` and remain unchanged. |

Submission, review, publication, and retirement return `{id,status}`. Status can be `pending_review`, `approved`, `rejected`, `published`, or `retired`. Use the team submission receipt's ID for subsequent operations. The submitter, assigned reviewer, and maintainer must be distinct. The review decision is final. The `evidenceRef` must identify independent evidence and cannot equal `proof`. Each action and version pair can be published only once per tenant, even after retirement.

Keep app lists, control labels, snapshots, raw demonstrations, and scripts out of the team catalog. The proof digest links the contract to evidence. The service records a decision from the contract, proof, and action scope. The submitter cannot approve their own proposal.

**Selection order.** The local agent first looks for an independently verified private capability matching the current scope. If none matches, it fetches and validates `capability-index` online. Only a `404` triggers a query to the legacy online `capability-catalog`. The agent chooses the highest compatible active release (`1.x`) for each native action. It filters the actions by local permissions, driver support, and live controls. Each invocation uses the current member's own snapshot and one-time reference without a new demonstration. Remote grants cannot be used offline.

## CodePlan lookup and execution

These routes require the business database and access to the requested scope. `project` and `task` identify a scope. Normal identifiers are 1–80 lowercase letters, digits, dots, underscores, or hyphens, starting with a letter or digit. `@common` is the project name for shared common plans. Revisions are decimal strings. Keep the returned version and revision together.

| Route | Role | JSON request and response |
| --- | --- | --- |
| `POST /v1/anpa/shared-index` | Member or `maintainer` | `{}` or `{after:{project,task}}` → `{index, entries, next}`. Use `next` as the next `after`. Lists only visible, shared plans for the tenant. |
| `POST /v1/anpa/catalog` | Member or `maintainer` | Same input as `shared-index`. The compatibility response uses `catalog` for the field returned as `index` by the newer route. |
| `POST /v1/anpa/sync` | Member or `maintainer` | `{project,task}` → `{catalog,generation,shared,route,shard,prepared,retryLimit}`. Member responses also include `feedbackAccount`. `prepared` is `{revision,version,plan}`, with null version and plan when no plan applies. |
| `POST /v1/anpa/prepare` | Member | `{project,task}` → `{revision,version,plan}`. Reads the caller's personal plan. |
| `POST /v1/anpa/retry-policy` | Member | `{}` → `{retryLimit}`, the number of automatic retries after the first verification attempt. |
| `POST /v1/anpa/offline-sync` | Member, when signing and offline exports are enabled | `{project,task}` → signed envelope `{kind,body,signature}`. `body` is a JSON string with the scope and shared snapshot or withdrawal marker. |
| `POST /v1/anpa/network` | Member | `{}` → personal .anpa capability network with `format`, `schemaVersion`, `roots`, `nodes`, and `sha256`. |
| `POST /v1/anpa/artifact` | Member, with an artifact store configured | `{project,task,revision,version,id}`. Add `shared:true` for a shared plan. Returns `{sha256,encoding,content}` for a blob referenced by the pinned plan, with base64 content. |
| `POST /v1/anpa/history` | `maintainer` | `{}` or `{project,task}`, optionally with `before`. Returns `{entries,next}` and the scope for scoped queries. Each page has up to 32 records. Continue with `before: next` and the same filters. `null` means the last page. |
| `POST /v1/anpa/remote-prepare` | Policy-authorized member in a server-only scope | `{project,task}` → `{status:"remote_ready",version,revision}`. |
| `POST /v1/anpa/remote-execute` | Same as remote prepare | `{project,task,version,revision,executionInputs}` → `{status,runId,version,revision,outputs}`. Supply the pinned version and revision and inputs allowed by policy. Prepare again if the active release changes. |

## Submission, review, and rollback

These routes also require the business database. Learning and feedback require explicit consent. Send approved structured data and evidence references only.

| Route | Role | JSON request and response |
| --- | --- | --- |
| `POST /v1/anpa/submit` | Member | `{project,task,eventId,sourceRef,reviewerId,consent:true,plan}`. May include `evidence` and `publication`. The service selects an independent verifier for configured scopes. Returns 202 and `{id}` when accepted. |
| `POST /v1/anpa/finish` | Member | Completion includes `outcome` (`passed` or `failed`) and `consent`. To enqueue a candidate, also send `project`, `task`, `eventId`, `sourceRef`, `reviewerId` when required, and either `visiblePlan` or `observation`. Shared candidates can include `publication` and `evidence`. Returns 202 and `{status:"queued",id}`, or 200 and `{status:"skipped"}`. |
| `POST /v1/anpa/feedback-account` | Member | `{}` → `{account}`, a value used to bind feedback to its submitter. |
| `POST /v1/anpa/feedback` | Member | `{project,task,eventId,evidenceRef,revision,version,outcome,consent:true}`. May include the caller's `account`. Version can be `null`, and the outcome is `passed` or `failed`. Returns `{status:"recorded"}` or `{status:"skipped"}`. |
| `POST /v1/anpa/review-next` | Assigned `reviewer` | Send `{}` or `{skip:[id]}`. Returns the next plan awaiting automatic review outside a verifier scope, or `{}` when none remain. The service claims items automatically by default. |
| `POST /v1/anpa/candidate` | Assigned `reviewer` or scoped `verifier` | `{id}` → candidate `id`, scope, `plan`, `reviewed`, and the current plan in `current`. May include origin, publication baseline, verification context, and an existing decision. |
| `POST /v1/anpa/review` | Same as candidate | Send `{id,receipt,checks}`, with all required acceptance checks for approval. Use `outcome:"rejected"` to reject a candidate. Automated review requires a `verification` digest. Approved shared common plans also require `replays`. When no verifier is configured, the service records a decision from the contract, evidence, content safety, and the current plan. Returns `{id,reviewed}`. Shared reviews can include `status`, `revision`, and `version`. |
| `POST /v1/anpa/release` | Member for private publish, `maintainer` for shared rollback | `{project,task,revision,version}`. The default visibility is `private`. Shared rollback requires `visibility:"shared"`. Use a null version to withdraw. Returns the new `{revision,version}`. |
| `POST /v1/anpa/queue-status` | `maintainer` | `{}` → `{learning,verification,monitoring}`, with counts as decimal strings. |
| `POST /v1/anpa/verify-next` | `verifier` | `{}` → candidate lease `{id}` or `{}` when none is available. The lease lasts 180 seconds. |
| `POST /v1/anpa/monitor-next` | `verifier`, or the assigned `reviewer` when no verifier is configured | `{}` → observation lease `{id,project,task}`, possibly with `plan`, `baseline`, `references`, or `status`. Returns `{}` if none is available. |
| `POST /v1/anpa/monitor-result` | Scoped `verifier`, or the assigned `reviewer` when no verifier is configured | `{id,project,task,verification}` with boolean `regression` or, where allowed, `notApplicable:true`. Returns `{status}`, with `revision` and `version` on rollback. |

Send `publication` as `{consent:true,revision,version}`. Version is a SHA-256 digest or `null` for a scope with no active plan. `evidence` maps every acceptance check name to its evidence reference. A plan requires `appliesWhen`, `excludesWhen`, `steps`, `checkpoints`, `stopWhen`, and `acceptance`. To report an observation, supply `observation.actions` entries containing `step`, and optionally a tool with its input and output bindings. See the [CodePlan workflow examples](./ANPA-EVOLUTION.EN.md#deploy-on-an-intranet-and-evolve-a-codeplan).

## Shared tool library

Members can discover and call only tools granted through `members`. With a relational database, the service reads active published versions from the database. `ANPA_TOOL_LIBRARY_DIR` only stages trusted records. A failed query or retired version cannot restore access from staged files. Without a database the service can read the legacy file library directly.

| Route | JSON request and response |
| --- | --- |
| `POST /v1/anpa/tool-capabilities` | `{}` or `{after}` → `{capabilities,next?}`. Entries include `{capability,description,inputs,outputs}`. Host tools include `execution:"host"`. Declared `targetInput` and `resourcesInput` bindings are included. Server contracts take precedence within a page. A capability may occur on multiple pages, so follow `next` when present. |
| `POST /v1/anpa/tool-dispatch` | `{capability,inputs}`. The host resolves the target from context. A server tool returns `{id,version,outputs}` after execution. If only a host tool qualifies, the result is `{status:"continue_in_host",reason:"host_execution",retry:false,capability,id,version}`. |
| `POST /v1/anpa/tool-list` | `{}` or `{after}` → `{tools}`. When another range is available, reuse `next` as `after`. |
| `POST /v1/anpa/tool-index` | Same input. Returns a checksummed `.anpa` v1 tool index page containing `format`, `schemaVersion`, `kind`, `tenant`, `tools`, `sha256`, and optional `next`. |
| `POST /v1/anpa/tool-resolve` | `{id,version}` → metadata and input and output contracts for that version. |
| `POST /v1/anpa/tool-call` | `{id,version,inputs}` → `{id,version,outputs}`. The server validates inputs and outputs against the pinned version's contract. |
| `POST /v1/anpa/tool-publish` | `maintainer` only. Accepts only `{id,version}`. The service reads the tenant’s trusted staged record and publishes it to the database, returning `{id,version,status:"published"}`. `desktop.control` requires team capability review. |
| `POST /v1/anpa/tool-retire` | `maintainer` only. Accepts only `{id,version}`. Revokes access while retaining the version record. Returns `{id,version,status:"retired"}`. |

For example, send `{"capability":"report.read","inputs":{"report-id":"sales-summary","period":"2026-12"}}` to `tool-dispatch`. The server filters versions by member access, prefers server tools, then sorts by ascending priority, ascending ASCII tool ID, and descending numeric version for the same ID. If a server candidate fails to start, it tries other server candidates. A host handoff confirms that ANPA validated the input and returned control to the host. The host acts under its existing authorization. MCP supplies the same decision in `structuredContent.hostFallback`.

If no implementation qualifies, the server returns `404`. Invalid server dispatch declarations or conflicting contracts among eligible versions return `409`. Invalid input returns `400`, and the shared concurrency limit returns `429`. Adapter execution or output validation failures return `422`. An incomplete scan or a failure to start every attempted adapter returns `503`. [Tool publication and dispatch rules](./ANPA-EVOLUTION.EN.md#shared-tool-library)

## MCP HTTP bridge

`tidu-anpa native mcp --http` starts a separate loopback listener whose only HTTP route is `POST /mcp`. Use the URL printed by the command. Send the dedicated `Authorization: Bearer $ANPA_MCP_TOKEN` header. The bridge uses its own `ANPA_TOKEN` for native API calls. Requests cannot include `Origin`. The `Host` must be `127.0.0.1` or `localhost` with the listener's port. The JSON body limit is 32 KiB.

| JSON-RPC method | Purpose |
| --- | --- |
| `initialize` | Negotiates `params.protocolVersion` and returns server information and tool capabilities. The `instructions` field describes how to return control on failure. With `--tools`, it also gives local-first guidance. Supports `2025-11-25`, `2025-06-18`, and `2025-03-26`. |
| `ping` | Returns an empty object. |
| `tools/list` | After initialization, lists tool names and their input schemas. The base tools are `anpa_prepare`, `anpa_preflight`, `anpa_execute`, and `anpa_finish`. With `--tools`, it also exposes `anpa_tool_capabilities`, `anpa_tool_dispatch`, `anpa_tool_list`, `anpa_tool_index`, `anpa_tool_resolve`, and `anpa_tool_call`. With `--desktop`, it adds [desktop tools](#mcp-desktop-tools). |
| `tools/call` | After initialization, send `params.name` and `params.arguments`. Tool output appears in `result.content`. Tool failures retain `result.isError:true`. The integration reads `result.structuredContent.hostFallback`. The JSON text contains the same `hostFallback` decision. |

When `anpa_preflight` reports a missing grant it preserves `execution.status` and provides a handoff decision. If `anpa_execute` lacks permission, receives a denial, or cannot run the plan, the result also includes `isError:true`. The host continues the conversation, respects approval requirements, and does not retry denied actions.

Requests with a JSON-RPC response return HTTP 200. Notifications without a response return 202. See [HTTP MCP setup](./ANPA-EVOLUTION.EN.md#connect-via-http-mcp) for configuration and examples.

### MCP desktop tools

Register the ANPA provider once in an MCP-compatible host. Use `tidu-anpa native mcp --desktop` for stdio or `tidu-anpa native mcp --http --desktop` for HTTP on the same machine. Desktop tools are off by default. Enable `--desktop` and `--tools` independently or together. The desktop backend must use HTTP on `127.0.0.1` and requires [desktop policy and permissions](#desktop-demonstration-and-reuse). In a new conversation, check that `tools/list` includes the following tools. When the host lacks a suitable local tool, it can call them in order for the user's goal.

| MCP tool | `params.arguments` | Result |
| --- | --- | --- |
| `anpa_desktop_capabilities` | `{}` | Lists currently authorized apps and actions. |
| `anpa_desktop_snapshot` | `{application,activate?}` | By default, leaves focus unchanged and never launches the app. Reads live controls, allowed actions, and single-use references. Treat labels as data. |
| `anpa_desktop_act` | `{application,ref,action,activate?,expectedText?}` | After validation, brings forward only a running app by default. Calls `desktop.control` with a fresh reference to mark the target, act once, and check the result. |

Use the app identifier returned by discovery for `application`. On an action, `activate:false` requires the app to be in the foreground already. Set `activate:true` only with explicit authorization to open the app or bring it forward. On success, `result.structuredContent` and the JSON text in `result.content[0].text` contain the same result. A verified action requires both `outputs.actions === 1` and `outputs.verified === true`. On failure, `result.isError` is `true` and the host follows `result.structuredContent.hostFallback` to continue the conversation. An unverified receipt remains in `hostFallback.receipt`. Never replay the action.

## Compatibility team service

The main package's `tidu-team-server` starts this service. It uses team credentials and its configured project. Its `/v1/team` namespace runs separately from native ANPA. Business `POST` requests carry JSON objects up to 16 KiB. Task IDs are UUIDs. Task responses include `id`, `owner`, `goal`, `policy`, `status`, and `trace`. Depending on state they can also include a planning action, current step, or revision awaiting verification.

| Route | Access and request |
| --- | --- |
| `GET /health` | No token. Returns `{status:"ok"}`. |
| `GET /v1/team` | Team member or verifier. Returns `{protocol,project,role}`. |
| `POST /v1/team/tasks` | A member sends `{project,goal,requestId}` to start or resume the same goal. |
| `GET /v1/team/tasks/{id}` | The task owner or a verifier reads task status. |
| `POST /v1/team/tasks/{id}/plan` | With server-side planning disabled, the owner sends `{planningId,summary,instruction}`, or `{planningId,summary,blocked:true}` to report a block. |
| `POST /v1/team/tasks/{id}/report` | The owner sends `{stepId,summary,passed}`. A passing check also requires `revision`. |
| `POST /v1/team/tasks/{id}/verify` | An independent verifier sends `{revision,summary,passed}`. |
| `POST /v1/team/tasks/{id}/resume` | The owner sends `{}` to resume the task. |

## Deployment-managed external interfaces

For directory integration, the native service calls `POST /introspect` with the form field `token` and a service credential. It checks the returned `active`, `iss`, `aud`, `exp`, `sub`, and `groups` claims. For external artifact storage, the native service calls `GET /{tenant}/{owner}/{sha256}`, attaches the configured storage credential if present, and verifies SHA-256 before returning bytes to the client. The deployment gateway provides the HTTPS artifact download URL.
