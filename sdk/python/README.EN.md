# AI-Tidu9 Python SDK

<p align="center">
  <strong>Call AI-Tidu9 capabilities from Python without duplicating the control plane.</strong><br>
  No third-party runtime dependencies · Synchronous client · Bounded provider calls
</p>

[AI-Tidu9](https://github.com/skillnull/AI-Tidu9/blob/main/docs/README.EN.md) · [Examples](https://github.com/skillnull/AI-Tidu9/blob/main/docs/EXAMPLES.EN.md) · [Capability ecosystem](https://github.com/skillnull/AI-Tidu9/blob/main/docs/ECOSYSTEM-SDK.EN.md) · [简体中文](./README.md)

The AI-Tidu9 Python SDK is a lightweight client for the AI-Tidu9 runtime's Provider API, not for the standalone Tidu ANPA service. Policy, permissions, isolation, routing, and auditing remain in the runtime; the Python process only sends requests and receives structured results.

A custom Python client can use ANPA's HTTP interface to discover and call an exact shared tool version. [ANPA tool library HTTP interface](https://github.com/skillnull/AI-Tidu9/blob/main/docs/ANPA-EVOLUTION.EN.md#shared-tool-library)

```mermaid
flowchart LR
  App[Python app] --> SDK[ai-tidu9 SDK]
  SDK --> API[AI-Tidu9 Provider API]
  API --> Gate[Permission and isolation policies]
  Gate --> Provider[Model, agent, or tool provider]
  Provider --> Result[Output, usage, and evidence]
```

## 📦 Requirements and installation

- Python 3.10 or newer;
- A reachable AI-Tidu9 runtime;
- No third-party runtime dependency.

Install the development build from this repository:

```bash
python3 -m pip install ./sdk/python
```

> [!NOTE]
> The SDK shares synchronized version metadata with `@skillnull/tidu`. It is not another control plane and never accesses AI-Tidu9 SQLite or PostgreSQL directly.

## 🚀 Minimal runnable example

Start the AI-Tidu9 runtime before creating the client:

```python
from ai_tidu9 import TiduClient

client = TiduClient("http://127.0.0.1:9639")

providers = client.list_providers()
result = client.invoke_provider(
    "company.reviewer",
    "review",
    {"text": "Review this bounded change."},
    timeout_ms=10_000,
    maximum_output_bytes=64_000,
)

print(result.output)
print(result.usage)
print(result.evidence)
```

`list_providers()` returns metadata visible to the current identity. `invoke_provider()` still crosses platform permission, trust, and isolation checks; discovering a provider never grants invocation permission automatically.

## 🧭 API at a glance

| API | Purpose | Result |
| --- | --- | --- |
| `TiduClient(endpoint, api_key=None, timeout=30)` | Create a synchronous client | `TiduClient` |
| `list_providers()` | List visible providers | `list[dict]` |
| `invoke_provider(...)` | Invoke a capability inside AI-Tidu9 boundaries | `CapabilityInvocationResult` |

`CapabilityInvocationResult` exposes these fields:

| Field | Meaning |
| --- | --- |
| `output` | JSON-compatible provider output |
| `usage` | Optional provider-reported usage, not necessarily the vendor's billable usage |
| `evidence` | Minimal, non-sensitive evidence identifiers as strings |

Optional invocation bounds:

- `tenant_id`: pass the organization boundary to policy and audit controls;
- `timeout_ms`: limit the duration of a capability call;
- `maximum_output_bytes`: limit the serialized response size.

## 🛡️ Error handling and security boundaries

Invalid arguments raise `ValueError`. Network failure, timeout, invalid JSON, and platform rejection raise `TiduError`. The caller decides whether to retry, degrade, or terminate; never assume a failed response means the operation did not execute.

```python
from ai_tidu9 import TiduClient, TiduError

try:
    result = TiduClient("http://127.0.0.1:9639").invoke_provider(
        "company.reviewer",
        "review",
        {"changeId": "example"},
    )
except TiduError as error:
    print(f"Capability call failed: {error}")
```

- Use loopback for personal local mode. Remote and enterprise access requires HTTPS and identity controls.
- `api_key` is sent only as a Bearer Token. Never hard-code, log, or commit it.
- The SDK never reads Codex, Cursor, browser, or other host credentials.
- A timeout does not prove server-side cancellation. Never blindly retry non-idempotent operations.

Run the SDK tests:

```bash
python3 -m unittest discover -s sdk/python/tests
```
