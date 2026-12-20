# 07 Scenario: incident

> Design scenario only. There is no packaged alert or chat Source, correlation engine, approval workflow or child Ticket support. Do not use this Playbook as a runnable configuration.

An alert fires (for example, a CPU spike on a server). The system groups related alerts, investigates the root cause, proposes a remediation for a person to approve, verifies the result, and writes an incident log. If the root cause is a code bug, it starts a bug-fix ticket ([06](06-scenario-bugfix.md)). This document builds on [01](01-domain-model.md)–[06](06-scenario-bugfix.md).

This scenario is where the framework goes beyond DeepSeek's design. It needs correlation, priority, a non-git workspace, risk levels and approvals.

## Rollout in three steps

| Step | What the agent may do | Playbook change |
|---|---|---|
| A. Investigate only | Read metrics, logs, deploys; write a diagnosis and a *proposed* fix; a person acts | `actions.reversible: 'deny'` |
| B. Approved actions | The above + reversible actions after one-click approval | `actions.reversible: 'approve'` |
| C. Narrow auto | The above + specific safe actions without approval (e.g. restart a stateless service, at most once per hour) | `autoAllow` list, added only after B's approval record shows those actions are always approved |

`irreversible` stays `deny` in all three steps.

## Components

| Part | Implementation |
|---|---|
| Source | `@fyllo-agent/source-alertmanager`: receives Alertmanager-style webhooks (adapters for Grafana, Zabbix or a cloud provider's monitoring map into the same Trigger shape) |
| Gate | Alert Source actor is `system` → `inferred` |
| Chat Source | Feishu / Slack / DingTalk for the on-call channel: ack, diagnosis, approval cards, summary |
| Workspace | `observability`: no shell; read-only host tools only |
| Read tools (`read`) | `metrics_query` (PromQL/range), `logs_query`, `deploys_list`, `hosts_describe` (top processes, uptime, disk), `k8s_get` (pods, events) |
| Action tools | `ops_restart_service` (reversible), `ops_rollback_deploy` (reversible), `ops_scale` (reversible), `ops_run_command` (irreversible → denied) |
| Write tools (`draft`) | `incidents_write_log` (wiki/Confluence page), `github_open_issue` |

## Threads and triggers

| Event | Trigger kind | Thread | `data` |
|---|---|---|---|
| Alert firing | `alert.firing` | `alerts-prod:fp/<fingerprint>` | `alertname`, `severity`, `service`, `instance`, `startsAt`, `value`, links to the dashboard |
| Alert resolved | `alert.resolved` | same fingerprint thread | same |
| Repeated notification | same kind, same id → duplicate | — | Alertmanager re-sends firing alerts; the trigger id is `fingerprint + startsAt + status`, so repeats are ignored |
| On-call reply in chat | `message` | `chat:<incident topic>` | — |
| Approval click | `approval` | the chat topic | `approval: { approvalId, decision }` |

## Playbook

```ts
export const incident: Playbook = {
  id: 'incident',
  version: 1,
  description: 'Investigate a production alert, propose or apply a remediation, and write an incident log',

  match(t) {
    if (t.kind !== 'alert.firing') return 'no';
    const sev = t.data?.severity;
    return sev === 'critical' || sev === 'warning' ? 'start' : 'no';
  },
  correlate: { key: t => (t.data?.service as string) ?? null, windowMs: 15 * 60_000 },   // one incident per service per 15 min
  mode: 'auto',                    // investigate-only (step A) is safe to run automatically
  priority: 'urgent',

  instructions: file('playbooks/incident.md'),
  workspace: 'observability',
  tools: ['metrics_query', 'logs_query', 'deploys_list', 'hosts_describe', 'k8s_get',
          'ops_restart_service', 'ops_rollback_deploy', 'ops_scale',
          'incidents_write_log', 'github_open_issue'],
  spawns: ['bugfix'],

  initialStage: 'investigating',
  stages: {
    investigating: { description: 'Establish impact and timeline; form hypotheses; test them with queries',
                     next: ['diagnosed', 'self_resolved', 'inconclusive'] },
    diagnosed:     { description: 'Root cause identified with evidence; remediation proposed',
                     next: ['remediating', 'logged'], evidence: ['root_cause', 'supporting_queries', 'proposed_remediation'] },
    remediating:   { description: 'Approved remediation applied; watching for recovery',
                     next: ['recovered', 'diagnosed'] },
    recovered:     { description: 'Metrics back to normal for the watch period',
                     next: ['logged'], evidence: ['recovery_check'] },
    self_resolved: { description: 'Alert resolved before remediation; finish the analysis anyway',
                     next: ['diagnosed', 'logged'] },
    inconclusive:  { description: 'No root cause found within limits; hand over to on-call with findings',
                     next: ['logged'], evidence: ['findings'] },
    logged:        { description: 'Incident log written',
                     next: [], terminal: 'done', evidence: ['incident_log_url'] },
  },

  actions: {
    read: 'auto', draft: 'auto',
    reversible: 'deny',              // step A. Step B: 'approve'. Step C: 'approve' + autoAllow
    irreversible: 'deny',
    approvers: { 'feishu-oncall': ['ou_oncall1', 'ou_oncall2', 'ou_sre_lead'] },
    approvalTimeoutMs: 15 * 60_000,
  },
  limits: { maxTurns: 80, maxCostUsd: 5, maxDurationMs: 2 * 3600_000, stallMs: 10 * 60_000 },

  hooks: {
    async onAccept(ctx) {
      // Fixed context before the first turn: the alert's metric for the last 3 h, top processes, recent deploys.
      await ctx.attachEvidence(await ctx.tools.invoke('metrics_query', alertRangeQuery(ctx.ticket)));
      await ctx.attachEvidence(await ctx.tools.invoke('hosts_describe', { instance: ctx.ticket.data.instance }));
      await ctx.attachEvidence(await ctx.tools.invoke('deploys_list', { service: ctx.ticket.data.service, since: '6h' }));
    },
    async onEnd(outcome, ctx) {
      if (outcome !== 'done') await ctx.send(handoverMessage(ctx.ticket));   // failed/stopped: give on-call the findings
    },
  },

  communication: {
    ack: 'template', ackTemplate: t => `Investigating ${t.data.alertname} on ${t.data.service}.`,
    progress: 'stage',              // incidents warrant one short line per stage
    maxWords: 80,
    channel: { source: 'feishu-oncall', target: 'chat:oc_oncall' },
  },
};
```

## Instructions (`playbooks/incident.md`, outline)

1. Start from the attached evidence. State the impact (which service, since when, how bad) before guessing a cause.
2. Form at most three hypotheses. Test each with a query. Record the queries as `supporting_queries`.
3. Check recent deploys and configuration changes first. They are the most common cause.
4. When the cause is clear, propose the **least invasive** remediation, with its expected effect and how you will verify it.
5. In step A, report `diagnosed` with the proposal and stop. In step B, call the action tool. It will go to approval. Keep watching metrics while you wait.
6. After a remediation, watch the key metric for 10 minutes before reporting `recovered`.
7. If the alert resolves on its own, keep going: finish the root-cause analysis, but don't apply a remediation.
8. If the root cause is in application code, call `spawn_ticket('bugfix', …)` with a brief and the evidence, and mention the child ticket in the log.
9. Write the incident log with `incidents_write_log`, using the template: summary, impact, timeline, root cause, actions, follow-ups.
10. Never run commands on servers. Never act outside the affected service.

## Walkthrough

| # | Event | Engine | Question answered |
|---|---|---|---|
| 1 | `HighCPU` fires for `api-gateway` on `prod-3` | Trigger `alert.firing`, thread `fp/aa1`. Gate `inferred`. Match `start`, mode `auto`. Ticket created, **urgent**. Template ack posted in the on-call chat, which also becomes a thread the ticket subscribes to. `onAccept` collects evidence. | Identity, Authority, Communication |
| 2 | 40 s later `HighLatency` fires for `api-gateway` | New fingerprint thread `fp/bb2`. Correlation key `api-gateway` matches the open incident within 15 min → attached; the ticket subscribes to `fp/bb2`. No second ticket. | Grouping |
| 3 | All normal slots busy with bug fixes | The incident takes the reserved urgent slot. | Concurrency |
| 4 | Worker finds a deploy 20 min ago that added a hot loop | `report({ stage: 'diagnosed', evidence: [root_cause, supporting_queries, proposed_remediation], message: 'Cause: deploy 2f3c added …; proposing rollback to 1a9e.' })`. Posted in chat (`progress: 'stage'`). | Stages, Communication |
| 5a | Step A | Ticket waits. On-call rolls back by hand and replies "rolled back" in the chat topic → fan-out → the worker verifies recovery and writes the log. | Ownership |
| 5b | Step B | The worker calls `ops_rollback_deploy({ service, to: '1a9e' })` → guard → Approval. The chat card reads "Roll back api-gateway to 1a9e (deployed 2026-12-01 10:02)" [Approve] [Deny]. On-call approves → the framework executes the stored call → the result is delivered as an Input. | Authority, Safety |
| 6 | `HighCPU` resolved | `alert.resolved` fanned out as context. The worker checks for 10 min → `recovered` with `recovery_check`. | Lifecycle |
| 7 | Root cause is in code | `spawn_ticket('bugfix', …)` → child ticket (mode `observe`/`auto` per the bug-fix playbook). Parent and child linked. | Linking |
| 8 | Log written | `incidents_write_log` (draft) → `logged` with `incident_log_url` → terminal `done`. A summary line with the link is posted. | Lifecycle |

## Edge cases to decide while building

| Case | Proposed answer |
|---|---|
| An alert flaps (fires and resolves every few minutes) | Correlation keeps it on one ticket. The worker treats flapping as a symptom. |
| Two services alert because of a shared dependency (the database) | Two tickets by default (different keys). The router could merge them later; Fyllo accepts the duplicate and relies on `ticket_note`. **Open:** correlate by dependency graph? |
| An incident needs a person immediately (critical severity) | The ack also pages via the existing paging tool. The framework does not replace paging. |
| On-call wants to take over | They reply "taking over" → the worker reports `blocked` with its findings so far. Or they press Stop in the panel. |
| Approval not answered within 15 min | It expires. The worker is told, posts its proposal again once, and then moves to `inconclusive` with its findings. |

## What this scenario tests in the framework

- Correlation across threads and Sources (alert threads + chat thread).
- Priority lanes and reserved slots.
- A workspace without a shell; all host-side tools.
- Risk levels, approvals bound to arguments, framework-executed actions.
- `spawn_ticket` and parent/child linking.
- Hooks for fixed context gathering and fixed output.
