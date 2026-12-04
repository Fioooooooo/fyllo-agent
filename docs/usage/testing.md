# Testing your application

Fyllo applications are tested without a model and without tokens. `@fyllo-agent/testing` gives you an in-memory store, a **fake runtime** that plays scripted worker turns, and a CLI Source to type into. Your playbooks, Gate and Sources run for real; only the model is scripted.

```bash
pnpm add -D @fyllo-agent/testing vitest
```

## A complete scenario test

This test uses the toy `echoPlaybook` that ships with the package. Replace it with your own playbook; the structure stays the same.

```ts
// echo.test.ts
import { activityOf } from '@fyllo-agent/core';
import { createHarness, echoPlaybook, type Step, type TurnView } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';

// Turn 1: the worker receives the assignment card (JSON) and reports.
function echoTurn(view: TurnView): Step[] {
  const card = JSON.parse(view.messages[0]!.text);
  const text = card.trigger.text.replace(/^!echo\s*/, '');
  return [
    {
      tool: 'report',
      args: {
        state: 'ready',
        stage: 'echoed',
        summary: 'Echoed the text',
        evidence: [{ name: 'echo_text', kind: 'text', value: text }],
        message: text,
      },
    },
  ];
}

// Turn 2: the person's reply arrives as an Input; finish.
const finishTurn: Step[] = [
  { tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Person replied' } },
];

test('echo: request, reply, done', async () => {
  const h = await createHarness({
    playbooks: [echoPlaybook],
    scripts: [[echoTurn, finishTurn]],   // one script per worker session, in the order they open
  });

  await h.say('!echo hello');            // types on the CLI and waits until everything settles
  expect(h.cli.sent.map((m) => m.text)).toEqual(['hello']);
  const ticket = h.store.snapshot().tickets[0]!;
  expect(ticket.stage).toBe('echoed');
  expect(activityOf(ticket)).toBe('needs_person/review');

  await h.say('thanks');                 // same thread: delivered to the ticket's worker
  expect(h.store.snapshot().tickets[0]).toMatchObject({ status: 'ended', outcome: 'done' });

  expect(h.runtime.unscripted()).toEqual([]);   // the worker never ran out of script
  expect(h.runtime.scriptErrors()).toEqual([]); // no scripted turn threw
  await h.stop();
});
```

## How the pieces fit

| Piece | What it does |
|---|---|
| `createHarness` | Starts a real engine (`createFramework`) with `memoryStore()`, `fakeRuntime()` and `cliSource()`, a manual clock and ids `id-1`, `id-2`, … The CLI person is `me`, an allowlisted human. |
| `h.say(text, overrides?)` | One CLI line → a `message` Trigger on thread `cli:main` (or `cli:<topic>` for `#topic text`), addressed to the agent. Waits until the engine and the fake runtime are quiet. Override any Trigger field, e.g. `{ addressed: null }` for an unaddressed message. |
| Scripts | Each worker session plays one script: a list of turns. A turn is a list of steps (`{ tool, args }` or `{ text }`), or a function `(view) => Step[]` that sees the messages the worker received (`view.messages`), the session spec and earlier turns. |
| Tool calls | Go through the session's guard and the framework's real tool bindings, so a refused report is refused exactly as in production. Results are in `h.runtime.session(key).turns[i].calls`. |
| Assertions | `h.store.snapshot()` (triggers, threads, tickets, decisions, dispositions, tool calls, effects), `h.cli.sent` (messages to people), `h.events` (DomainEvents), `activityOf(ticket)`. |

What a worker receives:

- **Turn 1** starts with the assignment card, a JSON string: `{ ticket: { id, title, playbook, stage }, trigger: { id, kind, actor, text, data }, evidence: [...] }`.
- **Later Inputs** are JSON strings: `{ input: { id, kind, trigger, from, text } }`. Several Inputs can arrive in one turn.

Tool results look like `Report accepted. Stage: echoed. Ticket: open.` or `Report refused: cannot move from stage 'received' to 'done'. Allowed next stages: echoed, gave_up.`

## What to test

- **Matching:** that the events you expect start work, that others don't, and that inferred work in `observe` mode becomes a `would_accept` decision (`h.store.snapshot().decisions`).
- **Authority:** pass `allow: { humans: ['someone-else'] }` (or your own `gate`) and check that the request is ignored with the gate's reason.
- **Stages:** script a report that skips a stage or lacks evidence, and check the refusal text in the turn's `calls`.
- **Messages:** check `h.cli.sent`: which messages people get, on which channel, cut to `maxWords`.
- **Follow-ups:** use `#topic` lines to run tickets on separate threads and check that a reply reaches only its own ticket.

## Trying it by hand

From the Fyllo repository, `pnpm demo` starts the echo playbook on your terminal with a scripted worker: type `!echo hello`, see the reply, type anything to finish the ticket.
