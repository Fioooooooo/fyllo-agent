# 08 Testing

The test plan below describes the target architecture. Current coverage includes the engine, Store and ModelClient contracts, Sandbox contracts, and the GitHub issue-to-PR path. The full walkthroughs are acceptance targets.

- [Bug-fix example](../../packages/source-github/test/bugfix-example.test.ts): checks the published Playbook against its tested source, including observe mode and pending mentions.
- [GitHub walkthrough](../../packages/source-github/test/bugfix-walkthrough.test.ts): exercises the real tools with a scripted model and fake GitHub. PR review events and merge-driven completion are still planned.
- [Incident](07-scenario-incident.md): design only. Correlation, approvals and child Tickets are not yet testable in the engine.

## Acceptance criteria

- **The scenarios define acceptance criteria.** The walkthroughs in [06](06-scenario-bugfix.md) and [07](07-scenario-incident.md) should run as scenario tests against fakes: scripted Sources, a fake or scripted model, an in-memory or temporary store.
- **Everything is testable without tokens.** Live tests skip unless their environment variables are set. Keep those variables unset for offline runs of `pnpm check`.

## Test levels

Target coverage, including features not yet available:

| Level | What | How |
|---|---|---|
| Core unit tests | Every domain rule: dedup, fan-out, ownership, gate, match, mode, stage validation, approval binding, resume revalidation, scheduling order | Pure functions: `decide(state, command, env)`; table-driven tests; no mocks |
| Store contract | Documents, decision listing, key-value, effect queue (coalescing, ordering, parking), lease and fencing, crash between commit and dispatch | The contract suite in `@fyllo-agent/testing/contract`, run against every Store, on real SQLite |
| Loop helper | Guard before every tool call, steering between steps, interrupt, budgets | A scripted `ModelClient` returns fixed steps; no tokens |
| Model client contract | Tool-call round trip, usage, abort, error classification | The contract suite against `runtime-ai-sdk` with a fake server; a live check before each release or AI SDK upgrade |
| Source contract | Stable ids across refetch, own identity dropped, idempotent `send`, `gone` | Each Source package tests against its fake system (the fake GitHub, a fake Alertmanager, the fake chat Source) |
| Scenario tests | The walkthroughs in 06 and 07 | The `@fyllo-agent/testing` harness: scripted Sources emit Triggers; the fake runtime or a scripted model plays the worker and the router; assert dispositions, messages sent and the ticket timeline |
| Constraint tests | Things that must never happen | One test per rule in [05](05-safety.md) |
| Live checks | Adapters against the real systems they wrap | Opt-in tests started by a person with credentials in environment variables; skipped without credentials |
| Replay | Real behaviour without real side effects | Recorded Triggers (with consent) replayed against a build in `observe` mode; the decisions diffed |

The fake runtime and the scripted model matter most. They make every engine behaviour testable without an LLM, so changes to the core stay cheap.
