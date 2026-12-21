# Docs guidelines

Every agent that changes code or docs in this repository follows these rules.

## The three kinds

| Folder | For | Rule |
|---|---|---|
| `content/docs/design/` | People who shape Fyllo | The design only. The source of truth for concepts and names. |
| `content/docs/usage/` | Developers and their coding agents who build on Fyllo | What works today, and how to use it. Ships inside `@fyllo-agent/core`. |
| `content/guidelines/` | Agents working on this repository | How to work here. |

## Design docs

- Describe the design only.
- No status banners, no "current" versus "target" text, no migration notes, no version tags, no milestones, no roadmap, no local paths. Git history records changes.
- Mark a part that is not built yet with one line: `Not built yet: …`.
- Mark an unresolved question with **Open**.
- When a design decision changes, update the affected design docs in the same change. Show the design change first, and wait for the user's OK before coding.
- Don't bump the design version.

## Usage docs

- `content/docs/usage/README.md` is the entry point. The docs cover everything needed to build an application on Fyllo: guides (setup, concepts, Sources, playbooks, tools, testing, production) and the API reference.
- `@fyllo-agent/core` ships them, copied in at pack time. Users tell their agent to read `node_modules/@fyllo-agent/core/docs/README.md`. Edit `content/docs/usage/`, never the copy in `packages/core/docs/`.
- Write them so an agent can act on them: exact package names, complete code examples, concrete steps.
- Describe current behavior only. No change history, such as "is now", "no longer supported" or migration notes.
- Keep them self-contained: link only to other files in `content/docs/usage/`, because the design docs are not shipped.
- Every change to the public API, or to how applications use Fyllo, updates the usage docs in the same change.
- Every package has a README, linked from the root README, and a reference page in `content/docs/usage/reference/` that names every exported symbol.

## The doc check

- The pre-commit hook runs `pnpm check:docs`. It checks links and anchors, package READMEs and reference pages, exported symbols, and it runs the usage TypeScript examples.
- It does not check that a description is still true. After you remove or rename something, search all of `content/` for its name and fix every mention.

## Writing

- Short sentences, one idea each. Common words.
- Name things directly. Use the domain terms from [the domain model](../docs/design/01-domain-model.md).
