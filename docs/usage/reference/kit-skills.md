# @fyllo-agent/kit-skills

Install `@fyllo-agent/kit-skills` alongside `@fyllo-agent/core`. Await setup before `createFramework` and put the result in [`Playbook.kits`](../writing-a-playbook.md#kits).

```ts
import { agentSkills } from '@fyllo-agent/kit-skills';

const skills = await agentSkills({ dir: './skills', only: ['triage'] });
```

## API

```ts
export function agentSkills(options: {
  dir: string;
  /** Only these skills. Default: every skill in `dir`. Unknown names throw. */
  only?: string[];
  /** Default `skill_read`. */
  toolName?: string;
}): Promise<WorkerKit>;
```

Put a `SKILL.md` in each skill directory. For `skills/triage/SKILL.md`:

```md
---
name: triage
description: Diagnose a reported issue before choosing a repository.
---
Read the issue and check the affected service.
```

Only top-level `name` and `description` are read. Use plain or quoted values, `|` or `>` blocks. The name must equal the directory name and the description has at most 1,024 characters. Invalid metadata, duplicates and unknown `only` names fail setup. The prompt lists included skills. `skill_read({ name: 'triage' })` returns the instructions and file list. Pass `file` to read a file relative to that skill under the [document path rules](kit-markdown.md). The kit never runs scripts. A script must be reachable from the Worker's Sandbox to run there.
