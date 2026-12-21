# @fyllo-agent/kit-markdown

`markdownKnowledge` turns a host directory into a WorkerKit. The Worker sees `index.md` in its instructions and reads other documents on demand.

## Rules

- Await setup before calling `createFramework`. Changes to the index require rebuilding the kit.
- The read tool resolves paths within the configured directory. Expose only documents the Worker may read.

## Design

[Playbook kits](../../content/docs/design/03-playbooks.md#kits)

## Source layout

`src/index.ts`: index loading, directory listing and the `<name>_docs_read` tool.

## Docs

[API and example](../../content/docs/usage/reference/kit-markdown.md)
