# Deploy Tidu remotely

[Tidu usage guide](./TIDU.EN.md) · [简体中文](./REMOTE-DEPLOYMENT.md)

This document covers only server, enterprise control-plane, and cross-device deployment. Use the [local development guide](./LOCAL-DEVELOPMENT.EN.md) for repository development; the two workflows must remain separate.

Use separate data and credentials for Tidu's [team workflow platform](./TEAM-AGENT.EN.md). For the standalone Tidu ANPA service, follow [Install and deploy Tidu ANPA](./ANPA-INSTALL.EN.md), not the Tidu enterprise deployment steps on this page.

For a tool-library-only deployment, the standalone ANPA service reads versioned records from a managed directory and authorizes access by member identity. It can run independently of the CodePlan database and learning worker. [Shared tool library deployment](./ANPA-EVOLUTION.EN.md#shared-tool-library)

If the Tidu server has no Node.js or npm, use the [prebuilt self-host bundle](./SELF-HOST.EN.md) rather than building on the server as shown below.

## Enterprise single-node pilot

Inject the PostgreSQL password through the deployment system, then start the server runtime:

```bash
: "${TIDU_POSTGRES_PASSWORD:?inject with your deployment secret system}"
docker compose -f config/docker/compose.yml up --build
```

Verify the runtime and PostgreSQL on the server itself before enabling access:

```bash
curl -fsS http://127.0.0.1:9639/health
docker compose -f config/docker/compose.yml ps
```

Compose explicitly starts the enterprise edition. Confirm the health response includes `deployment: "enterprise"`.

Server runtime logs are written to `/var/lib/ai-tidu9/logs/runtime.log` in the persistent volume. The Services page shows the log, runtime-configuration, and reverse-proxy configuration locations; deployments without Nginx show “Not configured.” For an external Nginx deployment, provide its runtime-visible configuration path through `TIDU_NGINX_CONFIG_PATH`.

## Cross-device boundary

- Bind container management ports to the server loopback interface only.
- Cross-device access must use an HTTPS reverse proxy, identity authentication, and organization access controls.
- The enterprise server does not run `tidu setup` for employee devices and does not take over personal Codex configuration.
- Employee devices connect through their local AI-Tidu9 client to the administrator-provided HTTPS endpoint; enterprise and personal configuration remain isolated.

## Employee access and quotas

Inject the same dedicated `TIDU_ENTERPRISE_GATEWAY_TOKEN` into the runtime and trusted reverse proxy through the deployment system. Generate it with `openssl rand -hex 32`. After authenticating an employee, the proxy removes any client-supplied `X-Tidu-Enterprise-Gateway-Token`, `X-Tidu-Employee-Id`, and `X-Tidu-Enterprise-Scope` headers. It supplies the internal token, authenticated identity, and verified organization scope. Exclude credentials and headers from proxy logs. Apply separate access rules to employee and administrator routes.

On first setup, run `tidu enterprise recover-admin --reason "Initial administrator setup"` on the trusted server to obtain the administrator key, which is displayed once. Automation that uses `POST /api/enterprise/admin/initialize` needs a separately generated `TIDU_ENTERPRISE_BOOTSTRAP_KEY` in the deployment environment. Submit it as `X-Tidu-Enterprise-Bootstrap-Key` through the trusted management entry point, then remove the bootstrap key from the deployment environment after initialization. Access management routes over loopback or dedicated management HTTPS.

Sign in on the Enterprise page to save, activate, or roll back enterprise configuration. Enterprise service controls and configuration writes verify an administrator session. The CLI can exchange a temporarily injected `TIDU_ENTERPRISE_ADMIN_KEY` for a short-lived session. Supply administrator and bootstrap keys through the deployment secret system.

Configure the server model with `TIDU_PROVIDER`, `TIDU_PROVIDER_MODEL`, and `TIDU_PROVIDER_BASE_URL` when required. Inject `TIDU_PROVIDER_API_KEY` through the deployment system when the upstream requires authentication. Use the existing enterprise-state SDK on a trusted server to publish member roles, organization scopes, mandatory policies, model resources, and quotas. The resource ID must match the runtime's active virtual model ID. Each model request requires the nearest unique allocation in an active billing cycle, with `unit: "request"` on its pool. The runtime atomically authorizes and charges one request unit before dispatch. Admitted requests count even if the upstream fails or execution is interrupted. Model receipts still provide token counts. For existing pools with no unit or with token units, configure a separate request pool before admitting employee model requests.

Mandatory policies can match `model.inference`, `model.diagnostic`, `task.create`, `task.run`, `task.read`, `task.control`, `task.approve`, `capability.invoke`, and `scaling.submit`. Manage older enterprise tasks with missing owner metadata through a trusted storage administration process.

To publish enterprise configuration through the SDK, read `snapshot()`, prepare the update from that snapshot, and call `publish(update, snapshot.revision)`. Intervening quota charges, administrator operations, or other configuration updates cause `CONFIGURATION_CONFLICT`. Read a fresh snapshot and reapply the intended changes before publishing again.

The standard container does not include a scheduler worker. An embedded service can register a business worker on the same control plane using the scaling SDK. HTTP admission requires an active heartbeat from a worker that matches the tenant and resource group. PostgreSQL embedders must supply a dedicated transaction connection factory to `createPostgresqlScalingTaskStore`.

When upgrading the scaling SDK, retain `task.lease.generation` from `worker.lease()`. Pass it immediately after the task ID to `worker.renew`, `worker.complete`, and `worker.fail`. Renewal preserves the generation. Redispatch issues a new generation, and expired or superseded results are rejected. Drain existing workers before upgrading. A legacy lease without a generation enters normal recovery when it expires.

## Pre-production checks

- Verify capacity, backup restoration, administrator-key rotation, upgrades, and rollback.
- Verify organization scope, audit logs, database persistence, and least privilege.
- Never expose the server management port directly to the public internet.

When a local development change affects server deployment, update this document and its Chinese counterpart without adding remote steps to the local development workflow.
