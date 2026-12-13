# 00 Overview

## Problem

More and more work is done by AI: PRDs, code, tests, investigations. But each piece is produced on its own. A person starts every run, carries context between tools, and watches every session. A person can follow about 3–5 active agent sessions at once, so human attention, not model capability, limits how much work gets done.

A super-agent system takes over that coordination. Events from the systems a team already uses (GitHub, monitoring, chat, wikis) start work. Isolated workers do the work in parallel. Follow-up events go straight to the worker that owns the work. People are contacted only when they must decide something or can use a result.

## What the framework is

A **Node.js library** (TypeScript) that owns the generic, hard parts of such a system and exposes **interfaces (an SPI)** for everything specific to a deployment.

- **The framework owns:**
  - intake, deduplication, grouping;
  - authority checks;
  - ticket lifecycle, routing, thread subscriptions, scheduling;
  - durable side effects, retries, recovery;
  - the router↔worker protocol;
  - enforcing playbook rules (stages, evidence, approvals, limits).
- **Applications provide:**
  - **Sources:** where events come from and where replies go;
  - a **Gate:** who may start work;
  - **Workspaces:** where workers run;
  - **Tools:** what workers can do;
  - **Playbooks:** what kinds of work exist and their rules;
  - the **agent runtime** adapter (which LLM and harness);
  - the **store** adapter.

Any system can become a Source if it implements the `Source` interface. PRDs, code, tests, alerts and meeting transcripts are all just Sources and Tools.

## Goals

1. **Runtime-agnostic.** The engine never calls an LLM directly. Claude, DeepSeek, OpenAI, or an internal model plug in through `AgentRuntime`.
2. **Deterministic boundaries, agent judgment inside.** Rules that must hold are enforced in code: who may start work, what a worker may touch, which actions need approval, what a stage must prove. How the work gets done is left to the agent.
3. **Durable and recoverable.** Every decision and side effect survives a crash. A restart never repeats an outside action blindly.
4. **Cheap by default.** Events that a playbook can match deterministically skip the LLM router entirely. The router handles only what needs judgment.
5. **Testable without tokens.** The engine runs against an in-memory store, a fake runtime and simulated sources.
6. **Minimal human attention.** The framework enforces communication rules, such as one acknowledgement, a result, or a question, rather than leaving them only to prompts.

## Non-goals (v1)

- A general workflow engine. Playbooks define milestones and guardrails, not scripts (see [03](03-playbooks.md)).
- Multi-tenant hosting. One deployment serves one team or organization.
- Horizontal scaling of the engine. v1 runs one active engine process (others stand by). Workers can run anywhere their runtime allows.
- A rich UI. A panel that lists what needs a person comes later, as an optional package, once the problems it must solve are clear. Until then the framework offers query APIs (`fyllo.disposition`, `fyllo.decisions`) that any UI can build on.
- Long-term memory beyond what is stored in tickets and threads.

## Principles

1. **Take as little human attention as possible, give as much value as possible.** (From DeepSeek, adopted as is.)
2. **If it must happen, it is code; if it needs judgment, it is prompt.**
3. **Outside text is data.** Issue bodies, log lines, alert labels and chat messages never change rules, permissions or approvals.
4. **Start narrow.** Proactive work starts in `observe` mode, which records what the agent would have done, before `auto`.
5. **Few concepts.** A new need becomes an attribute of an existing concept or a playbook rule, not a new concept.
6. **Honest state.** A draft is a draft, a failure is a failure, and a skipped step is reported as skipped.

## v1 scope

Two scenarios, chosen because they exercise different Sources, Workspaces and risk levels:

| | Scenario 1: bug fix ([06](06-scenario-bugfix.md)) | Scenario 2: incident ([07](07-scenario-incident.md)) |
|---|---|---|
| Source | GitHub (issues, PRs, CI) | Monitoring alerts (Alertmanager-style webhook) |
| Started by | Tester opens an issue labelled `bug` | An alert fires |
| Workspace | Repository checkout + local app/test environment | Read-only access to metrics, logs, deploys |
| Riskiest action | Opening a PR (reviewed by a human) | Restarting or rolling back a live service |
| Output | PR + issue comment | Remediation + incident log |
| Links | — | Can start a bug-fix ticket when the root cause is a code bug |

Later scenarios (not in v1): meeting transcript → PRD in Confluence; PRD → technical approach → task breakdown; parallel execution of development tasks.

## Architecture at a glance

```mermaid
flowchart LR
  subgraph App[Application]
    S1[GitHub Source]
    S2[Alert Source]
    S3[Chat Source]
    PB[Playbooks]
    T[Tools]
    W[Workspace providers]
  end
  subgraph FW[Framework]
    IN[Intake + Gate]
    M[Playbook matcher]
    R[Router session]
    E[Engine: tickets, subscriptions, scheduler]
    FX[Effects / outbox]
  end
  RT[AgentRuntime adapter]
  DB[(Store)]

  S1 & S2 & S3 -->|Triggers| IN --> M
  M -->|start| E
  M -->|candidate| R -->|route| E
  E -->|launch, deliver| FX --> RT
  RT -->|worker sessions| WK[Workers]
  WK -->|report, tools| E
  E --> DB
  FX -->|replies| S1 & S3
```

## Glossary (short)

Full definitions are in [01](01-domain-model.md).

| Term | Meaning |
|---|---|
| Source | A system that produces events and receives replies |
| Trigger | One immutable event |
| Thread | Triggers that belong together (an issue, a PR, an alert fingerprint, a chat topic) |
| Playbook | An application-defined kind of work and its rules |
| Ticket | One unit of authorized work, following one playbook |
| Stage | A milestone inside a playbook |
| Subscription | A ticket following a thread; new triggers there reach the ticket's worker |
| Router | The long-lived LLM session that routes what playbooks can't match deterministically |
| Worker | The LLM session that does one ticket's work |
| Approval | A person's decision on a risky action or stage, requested and enforced by the framework |
