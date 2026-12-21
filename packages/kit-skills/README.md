# @fyllo-agent/kit-skills

`agentSkills` builds a WorkerKit from Agent Skills on the host. The prompt lists the selected skills; the Worker reads instructions and files on demand.

## Rules

- Each skill directory contains a `SKILL.md` whose name matches the directory.
- The kit reads files. It does not run scripts or copy them into a Sandbox.

## Design

[Playbook kits](../../content/docs/design/03-playbooks.md#kits)

## Source layout

`src/index.ts`: skill discovery, metadata parsing, selection and the read tool.

## Docs

[API and example](../../content/docs/usage/reference/kit-skills.md)
