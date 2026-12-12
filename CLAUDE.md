# Fyllo

Framework for super-agent systems. The design lives in `docs/design/` (read `README.md` there first); it is the source of truth for concepts and names. The usage docs for people building on Fyllo live in `docs/usage/`.

## Rules

- `@fyllo-agent/core` has **no runtime dependencies** and imports no vendor SDK. Anything that wraps a third-party library is its own adapter package.
- AI SDK types never leave `@fyllo-agent/runtime-ai-sdk`. Core and the SPI use Fyllo's own types.
- The engine core is pure: `decide(state, command, env) → { changes, effects, events, reply? }`, with time and ids in `env`. I/O happens only in the shell around it.
- Everything must be testable without tokens: use the fake runtime / scripted `ModelClient` from `@fyllo-agent/testing`.
- Use the terms from `docs/design/01-domain-model.md` in code, tool names and prompts. Don't invent synonyms.
- When a design decision changes, update the affected docs in `docs/design/` in the same change. Don't bump the design version: git history records the changes.
- All `@fyllo-agent/*` packages share one version number.
- **Usage docs live in `docs/usage/`**, with `docs/usage/README.md` as the entry point. They cover everything needed to build an application on Fyllo: guides (setup, concepts, how to write Sources, playbooks and tools, testing, running in production) and the API reference. They are for developers and their coding agents: `@fyllo-agent/core` ships them (copied in at pack time), so users can tell their agent to read `node_modules/@fyllo-agent/core/docs/README.md`. Write them so an agent can act on them: exact package names, complete code examples, concrete steps. Every change to the public API or to how applications use Fyllo updates `docs/usage/` in the same change. Keep them self-contained: link only to other files in `docs/usage/`, because `docs/design/` is not shipped.

## Working with me

- **Do only what I asked.** Don't add extra features, options or hardening. List ideas in one line each, and I'll choose.
- **Size alarm.** Before a change bigger than about 300 lines, stop and tell me why it's needed.
- **Short reports.** After a task, give 3–5 bullets: what changed, where, what's not done.
- **Say when unsure.** Clearly mark guesses, failures and skipped steps.
- **Design before code.** Show any design change by itself, and wait for my OK before coding.

## Commands

- `pnpm check`: typecheck, lint, tests. Run before committing.
- `pnpm test`: Vitest, runs from source without a build.
- `pnpm format`: Biome formatting and safe fixes.
