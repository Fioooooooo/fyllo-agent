# @fyllo-agent/testing

Test helpers for Fyllo and for applications built on it.
They run Sources, playbooks and the Gate end to end, without tokens.

## Rules

- Everything in Fyllo must be testable without tokens. These fakes make that possible.
- `vitest` is a peer dependency, used only by the contract suites.

## Design

- `content/docs/design/02-spi.md`: the interfaces that the fakes implement.
- `content/docs/design/04-engine.md`: the engine that the harness drives.

## Source layout

```
src/
  harness.ts         createHarness(): a whole framework on fakes, driven by CLI lines
  memory-store.ts    memoryStore(): an in-memory Store
  fake-runtime.ts    a fake AgentRuntime that plays scripted worker turns
  scripted-model.ts  scriptedModel(): a ModelClient that returns scripted responses
  fake-workspace.ts  fakeWorkspace(): a WorkspaceProvider that records its calls
  cli-source.ts      cliSource(): a Source that takes typed lines
  tool-context.ts    toolContext(): a ToolContext for testing one tool
  playbooks/         echoPlaybook, a minimal playbook
  contract/          @fyllo-agent/testing/contract: test suites that Store and ModelClient adapters must pass
  index.ts           the public API
```

## Docs

API reference: [content/docs/usage/reference/testing.md](../../content/docs/usage/reference/testing.md).
