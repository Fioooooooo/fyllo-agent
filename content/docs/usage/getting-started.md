# Run your first Ticket

This test sends `!echo hello`, checks that a Worker replies, then ends the Ticket on a follow-up. It runs the real Fyllo engine. The Store is in memory and the Worker follows a script instead of calling a model.

## 1. Install

Use Node.js 22.13 or later (24 recommended) and pnpm. In an empty directory:

```bash
pnpm init
pnpm add @fyllo-agent/core
pnpm add -D @fyllo-agent/testing vitest@^5
```

## 2. Save this as `first-ticket.test.ts`

```ts
// first-ticket.test.ts
import { activityOf } from '@fyllo-agent/core';
import { createHarness, echoPlaybook } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';

test('a request and its reply share one Ticket', async () => {
  const h = await createHarness({
    playbooks: [echoPlaybook],
    scripts: [[
      [{
        tool: 'report',
        args: {
          state: 'ready', stage: 'echoed', summary: 'Echoed hello', message: 'hello',
          evidence: [{ name: 'echo_text', kind: 'text', value: 'hello' }],
        },
      }],
      [{ tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Confirmed' } }],
    ]],
  });
  try {
    await h.say('!echo hello');
    expect(h.cli.sent.map((message) => message.text)).toEqual(['hello']);
    expect(activityOf(h.store.snapshot().tickets[0]!)).toBe('needs_person/review');

    await h.say('thanks');
    expect(h.store.snapshot().tickets).toMatchObject([{ status: 'ended', outcome: 'done' }]);
    expect(h.runtime.scriptErrors()).toEqual([]);
  } finally {
    await h.stop();
  }
});
```

## 3. Run it

```bash
pnpm exec vitest run first-ticket.test.ts
```

Expect **one passing test**. The harness captures the reply in `h.cli.sent` rather than printing it.

1. The CLI Source turns the first line into a Trigger. The default Gate admits `me`. `echoPlaybook` matches `!echo` and starts a Ticket on Thread `cli:main`.
2. The first scripted turn calls `report`. Entering `echoed` requires `echo_text`. The engine checks the evidence, sends the message and waits for review.
3. The second line reaches the open Ticket as an Input. The second turn enters the terminal stage `done`. No second Ticket is created.

To see the rule in action, remove `evidence` and rerun. The engine refuses the first Report and sends no reply. Restore it before continuing.

Next: [understand the concepts](concepts.md), [write your own Playbook](writing-a-playbook.md), or [test a GitHub bug fix locally](testing.md#a-playbook-with-a-git-workspace-and-github).
