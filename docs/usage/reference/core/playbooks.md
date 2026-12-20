# Gate and Playbooks

[Core reference](../core.md) · `@fyllo-agent/core`

Use `AllowlistEntry` for each Source in `allowlistGate`. The Gate decides admission strength (`Strength`); a Playbook decides whether a Trigger matches.

## Gate

```ts
interface Gate {
  admit(trigger: Trigger, ctx: GateContext): Admission;   // pure and synchronous
}
interface GateContext { threadHasLiveTicket: boolean }
type Admission =
  | { strength: 'explicit'; reason: string }
  | { strength: 'inferred'; reason: string }
  | { strength: 'none'; reason: string };
```

### `allowlistGate(config)`

```ts
import { allowlistGate } from '@fyllo-agent/core';

const gate = allowlistGate({
  'github-main': { humans: ['alice', 'bob'], bots: ['dependabot[bot]'] },
  'alerts-prod': { systems: 'inferred' },
  'chat':        { humans: ['ou_123'], requireMention: true },
});
```

| Actor | Result |
|---|---|
| Listed human who addressed the agent | `explicit` |
| Listed human who didn't | `inferred`, or `none` with `requireMention: true` |
| Listed bot | `inferred` |
| System actor, with `systems: 'inferred'` | `inferred` (systems are never `explicit`) |
| Anyone else, or a Source with no entry | `none` |

## Playbooks

`Playbook`, `StageSpec`, `Match`, `PlaybookMode`, `Priority`, `CommunicationPolicy`, `ActionPolicy`: see [Writing a playbook](../../writing-a-playbook.md). A playbook without `actions` gets this policy: `{ read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny' }`.

`Playbook.endOn?(trigger: Trigger, ticket: TicketInfo): EndOutcome | null` is a pure, synchronous [end rule](../../writing-a-playbook.md#ending-and-resuming-a-ticket). `EndOutcome` is `'done' | 'dropped' | 'closed'`.

`Playbook.limits?: { maxTurns?: number; stallMs?: number }` sets [Worker limits](../../writing-a-playbook.md#worker-limits) for each Ticket.

Core exports `WorkerKit { instructions?: string; tools?: ToolDefinition[] }`. `Playbook.kits?: WorkerKit[]` adds tools after Playbook tools and before Workspace tools. Trimmed, nonempty kit instructions follow the Playbook instructions in order, separated by blank lines before Stages.

`Playbook.tools?: (string | ToolDefinition)[]` accepts registry names or definitions. `createFramework` now throws for missing names and distinct tools sharing a name in the registry, a Workspace provider or a Worker's list (including protocol names). The same object counts once. Input schema conversion errors also throw (see [Tools](tools.md)).

### `definePlaybook(playbook)`

Returns `playbook` unchanged, typed as a `Playbook`. It checks nothing; see the [rules](../../writing-a-playbook.md#rules). Use one file per playbook: `export default definePlaybook({ … })`.
