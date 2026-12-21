# Testing guidelines

Every agent that writes or changes tests in this repository follows these rules.

## No tokens

- Everything is testable without tokens. Use the fake runtime and the scripted `ModelClient` from `@fyllo-agent/testing`.
- A test that needs a real system (a model, GitHub) is a live test. It skips unless its environment variables are set, and `pnpm check` never sets them.

## What to test

- Test the behavior a requirement asks for. Don't test cases the design doesn't describe.
- One test per behavior. Don't repeat the same check at another level.
- A check or guard for a real case gets a test that fails without it.
- When you remove a behavior, remove its tests in the same change.
- When a test fails, fix the cause. Don't weaken the assertion, and don't delete the test unless its behavior was removed.

## Fixtures

- Use neutral, generic names, such as the Thread `chat:general`, the repositories `app` and `lib`, and the human `alice`.
- Don't invent products, companies, ticket ids or stories to make a test look real.
- Keep a test short. Build only the state the behavior needs.

## Where tests live

- Engine rules: unit tests on `decide` in `packages/core/test/core/`, with no mocks. Use a table when several cases share one shape.
- SPI contracts: suites in `@fyllo-agent/testing/contract` (Store, ModelClient, Sandbox). Every implementation of that SPI runs its suite.
- Behavior of one implementation only: tests in that package.
- Scenarios across packages: the scenario harness from `@fyllo-agent/testing`, with fakes for Sources, the model and the Store.

## Before you commit

- `pnpm check` passes: lint, the `check:*` scripts (types, unused code, packages, docs) and all tests.
