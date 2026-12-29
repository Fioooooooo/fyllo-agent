# 08 Testing

How Fyllo itself is tested. It builds on all earlier documents.

- **The scenarios are the acceptance tests.** The walkthroughs in [06](06-scenario-bugfix.md) and [07](07-scenario-incident.md) run as scenario tests against fakes: scripted Sources, a fake or scripted model, an in-memory or temporary store.
- **Everything is testable without tokens.** A part that needs a real system (a model, GitHub, git) also gets an opt-in live check that a person starts. It skips without credentials.

## Test levels

| Level | What | How |
|---|---|---|
| Core unit tests | Every domain rule: dedup, fan-out, ownership, gate, match, mode, stage validation, approval binding, resume revalidation, scheduling order | Pure functions: `decide(state, command, env)`; table-driven tests; no mocks |
| Store contract | Documents, decision listing, key-value, effect queue (coalescing, ordering, parking), lease and fencing, crash between commit and dispatch | The contract suite in `@fyllo-agent/testing/contract`, run against every Store, on real SQLite |
| Loop helper | Guard before every tool call, steering between steps, interrupt, budgets | A scripted `ModelClient` returns fixed steps; no tokens |
| Model client contract | Tool-call round trip, usage, abort, error classification | The contract suite against `runtime-ai-sdk` with a fake server; a live check before each release or AI SDK upgrade |
| Sandbox contract | Commands, files, lifecycle and optional credential bindings | Run against each backend. Check the credential types enabled in its fixture. Test cleanup failures, recovery and lost replies with a fake cloud. An opt-in live check verifies header injection and access to a second host during the same operation. |
| Source contract | Stable ids across refetch, own identity dropped, idempotent `send`, `gone` | Each Source package tests against its fake system (the fake GitHub, a fake Alertmanager, the fake chat Source) |
| Scenario tests | The walkthroughs in 06 and 07 | The `@fyllo-agent/testing` harness: scripted Sources emit Triggers; the fake runtime or a scripted model plays the worker and the router; assert dispositions, messages sent and the ticket timeline |
| Constraint tests | Things that must never happen | One test per rule in [05](05-safety.md) |
| Live checks | Adapters against the real systems they wrap | Opt-in tests started by a person with credentials in environment variables; skipped without credentials |
| Replay | Real behaviour without real side effects | Recorded Triggers (with consent) replayed against a build in `observe` mode; the decisions diffed |

The fake runtime and the scripted model matter most. They make every engine behaviour testable without an LLM, so changes to the core stay cheap.
