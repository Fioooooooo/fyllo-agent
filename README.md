# Fyllo

Fyllo is a Node.js / TypeScript framework for building "super-agent" systems: a thin router and many isolated workers that act on events from GitHub, monitoring, chat and any other system that implements a `Source`. Applications provide Sources, Tools, Workspaces, Playbooks and a runtime adapter; Fyllo owns intake, routing, ticket lifecycle, approvals, durability and recovery.

**Status:** scaffold only. No framework code yet. The next step is milestone M0 (walking skeleton), see [docs/design/08-roadmap.md](docs/design/08-roadmap.md).

## Design

Start with [docs/design/README.md](docs/design/README.md) and read the documents in order.

## Layout

```
packages/
  core/       @fyllo-agent/core      engine, domain model, SPI (no runtime dependencies)
  testing/    @fyllo-agent/testing   in-memory store, fake runtime, scripted sources
docs/design/  design documents
```

More packages (stores, `runtime-ai-sdk`, sources, workspaces) are added as the milestones need them. See [02-spi](docs/design/02-spi.md#packages).

## Development

Requires Node.js 22.13 or later (24 recommended, see `.nvmrc`) and pnpm.

```bash
pnpm install
pnpm check        # typecheck + lint + tests
pnpm test         # tests only (Vitest); no build needed
pnpm build        # emit packages/*/dist with TypeScript project references
pnpm format       # apply Biome formatting and safe lint fixes
```

Tests import workspace packages from source (`vitest.config.ts` aliases `@fyllo-agent/*` to `packages/*/src`), so they run without a build.

### Adding a package

1. Create `packages/<name>/` with `package.json` (name `@fyllo-agent/<name>`, same version as the other packages), `tsconfig.json` (copy one from an existing package) and `src/index.ts`.
2. Add it to `references` in the root `tsconfig.json`, and to the package's own `references` for each workspace package it depends on.
3. Run `pnpm install` and `pnpm check`.
