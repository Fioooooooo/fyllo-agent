# Code guidelines

Every agent that writes code in this repository follows these rules.

## Real needs only

- Every feature, option, configuration and abstraction traces to a real source: a user request, a real application scenario, or a concrete requirement in the [design docs](../docs/design/README.md).
- Never invent scenarios, sample apps or "future users" to justify code.

## Think wide in design, build narrow in code

- In design, explore the problem fully and consider where it may grow.
- In code, build only what the current real need requires.
- Keep growth open through names, boundaries and type shapes. Add no hooks, parameters, strategy interfaces or plugin seams before a real requirement asks for them.
- Fyllo stays a small, clean, pure framework.

## No defensive code

- Build exactly the behavior the design and the current task call for.
- Add no validation, guards, fallbacks, `try`/`catch` or extra branches that no requirement asks for. Trust the types, the invariants and the contracts already in place.
- Validate only at a real trust boundary: input from people, from the model or from an outside system, where the design asks for it.
- Before you add a guard, name the requirement or the real sequence of events that needs it. If you can't name one, don't add it.
- Don't write code paths for cases the design doesn't describe.
- Don't catch an error only to throw it again with other words. The layer above already reports it.
- When a real case needs a check, a test must fail without it (see [Testing](testing.md)).

## No redundant code

- One helper lives in one place. When a second package needs it, export it from the first package and import it. Never copy it.
- In the same change, remove what the change makes unused: exports, types, branches, tests and docs.

## Packages

- **`core` is Fyllo, and `testing` belongs with it.** Everything Fyllo is and does lives in `core`. `testing` holds the fakes and contract suites that test `core` and check every integration. The other packages add no features to Fyllo. They are ready-made integrations, so an application can start without writing its own.
- An application can replace any integration with its own code without changing `core`. If it can't, the integration holds something that belongs in `core`.
- An integration only implements an SPI or a `WorkerKit`. It adds no concept, rule or engine behavior. When an integration needs one, that is a change to `core` and a design change.
- `@fyllo-agent/core` and `@fyllo-agent/testing` are the framework.
  - `core` holds the domain model, the SPI and the engine.
  - `testing` holds the token-free harness: the in-memory Store, fake runtime and Workspace, scripted model, CLI Source, scenario harness and contract suites.
- Every other package is an integration: an adapter that implements a core SPI or a `WorkerKit` for one product or platform. Name it `<kind>-<name>`, such as `runtime-ai-sdk`, `source-github`, `store-sqlite`, `workspace-git`, `sandbox-local` or `kit-mcp`.
- An SPI's types live in `core`, and each implementation is its own package. When `testing` has a contract suite for the SPI, every implementation runs it.
- `core` has **no runtime dependencies** and imports no vendor SDK. Anything that wraps a third-party library is its own package.
- AI SDK types never leave `@fyllo-agent/runtime-ai-sdk`. Core and the SPI use Fyllo's own types.
- One integration's details never leak into `core` or `testing`, and `core` never depends on an integration.
- The repository stays generic. No content for one application.
- All `@fyllo-agent/*` packages share one version number.

## Engine

- The engine core is pure: `decide(state, command, env) → { changes, effects, events, reply? }`, with time and ids in `env`.
- I/O happens only in the shell around it (`packages/core/src/shell/`).
- Use the terms from [the domain model](../docs/design/01-domain-model.md) in code, tool names and prompts. Don't invent synonyms.
