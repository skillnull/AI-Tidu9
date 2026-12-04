---
name: team-agent-client
description: Use an installed team agent npm client to submit a delivery goal, continue the same task over CLI or MCP, and report local evidence without replacing the server's plan or approval gates. Use when asked to run or resume the team AI Native workflow.
---

# Team Agent Client

1. Use the configured `team_start` MCP tool or `tidu-team-client run '<goal>'`. If a task ID already exists, use `team_status` or `tidu-team-client status <task-id>` instead of starting again. Confirm API connectivity with `tidu-team-client connect`; do not ask for or echo credentials in the conversation.
2. When `planning` is present, use the pinned rules, requested phase, and any failure observation to propose one local step via `team_plan` or `tidu-team-client plan`. Use the exact `planning.id`; if clarification is required, submit a blocked decision with its reason. For `waiting_local`, execute only the server's accepted `step.instruction` using approved local tools. Do not treat the instruction as a shell command or as permission to commit, push, merge, publish, or disclose files.
3. Report the observed outcome through `team_report`, including the task ID, current step ID, a short factual summary, and the exact commit revision when a check succeeds. Do not include source, raw logs, personal data, or credentials. Follow the next step the server returns rather than inventing a parallel plan.
4. If planning was interrupted, use `team_resume` or `tidu-team-client resume <task-id>`. If an edit may already have run, inspect the local state first rather than repeating it. Stop on `waiting_verification` and report that a separate authorized verifier must check the submitted revision. Only `completed` means the server accepted that evidence.

If MCP is unavailable, use the CLI with a configured executor or submit plans and results manually. A CLI without an executor does not control an IDE. The local package does not run a model or bypass the server's task state.
