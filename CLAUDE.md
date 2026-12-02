# Fyllo

Framework for super-agent systems. The design lives in `docs/design/` (read `README.md` there first); it is the source of truth for concepts and names.

## Rules

- `@fyllo-agent/core` has **no runtime dependencies** and imports no vendor SDK. Anything that wraps a third-party library is its own adapter package.
- AI SDK types never leave `@fyllo-agent/runtime-ai-sdk`. Core and the SPI use Fyllo's own types.
- The engine core is pure: `decide(state, command) → { changes, effects, events }`. I/O happens only in the shell around it.
- Everything must be testable without tokens: use the fake runtime / scripted `ModelClient` from `@fyllo-agent/testing`.
- Use the terms from `docs/design/01-domain-model.md` in code, tool names and prompts. Don't invent synonyms.
- When a design decision changes, update the affected docs in `docs/design/` in the same change and bump the version in `docs/design/README.md`.
- All `@fyllo-agent/*` packages share one version number.

## Commands

- `pnpm check`: typecheck, lint, tests. Run before committing.
- `pnpm test`: Vitest, runs from source without a build.
- `pnpm format`: Biome formatting and safe fixes.
