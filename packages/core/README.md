# @fyllo-agent/core

The Fyllo engine, the domain model and the SPI (the interfaces that adapter packages implement).
Every Fyllo application depends on this package.

## Rules

- No runtime dependencies. It imports no vendor SDK; adapters live in their own packages.
- The engine core is pure: `decide(state, command, env)` returns changes, effects, events and a reply.
  Time and ids come in through `env`. All I/O happens in `shell/`.
- Names follow `content/docs/design/01-domain-model.md`.

## Design

- `content/docs/design/01-domain-model.md`: Source, Trigger, Thread, Playbook, Ticket, Assignment, Stage.
- `content/docs/design/02-spi.md`: the interfaces in `src/spi/`.
- `content/docs/design/04-engine.md`: `decide`, effects, recovery.

## Entry points

- `@fyllo-agent/core`: for applications. Assembly, playbooks, the Gate, tools, domain types, errors.
- `@fyllo-agent/core/spi`: for adapter authors. The Source, Store, AgentRuntime, ModelClient and WorkspaceProvider interfaces.

Each name is exported from one entry only.

## Source layout

```
src/
  domain/   domain types: Trigger, Ticket, Playbook, Gate, actions and risks; definePlaybook
  core/     the pure engine: decide() and one file per command it handles
  shell/    I/O around the core: createFyllo, effect dispatcher, prompts, protocol tools, redaction, readDocument
  spi/      interfaces, tool types, errors; spi/index.ts is the @fyllo-agent/core/spi entry
  loop/     loopRuntime: an AgentRuntime that runs the model loop on a ModelClient
  gates/    allowlistGate
  index.ts  the @fyllo-agent/core entry
```

## Docs

API reference: [content/docs/usage/reference/core.md](../../content/docs/usage/reference/core.md).
The published package ships all usage docs: `node_modules/@fyllo-agent/core/docs/README.md`.
