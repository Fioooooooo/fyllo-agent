// Interactive M0 demo: type "!echo <text>" and the scripted worker echoes it back; reply to
// finish the ticket. No model, no tokens. Run with `pnpm demo` (builds first).
import { allowlistGate, createFramework } from '../packages/core/dist/index.js';
import {
  cliSource,
  echoPlaybook,
  fakeRuntime,
  memoryStore,
} from '../packages/testing/dist/index.js';

/** The scripted echo worker: turn 1 answers the assignment card, turn 2 the person's reply. */
const echoWorker = [
  ({ messages }) => {
    const card = JSON.parse(messages[0].text);
    const text = card.trigger.text.replace(/^!echo\s*/, '');
    if (!text) {
      return [
        {
          tool: 'report',
          args: { state: 'dropped', stage: 'gave_up', summary: 'Nothing to echo' },
        },
      ];
    }
    return [
      {
        tool: 'report',
        args: {
          state: 'ready',
          stage: 'echoed',
          summary: 'Echoed',
          evidence: [{ name: 'echo_text', kind: 'text', value: text }],
          message: text,
        },
      },
    ];
  },
  () => [{ tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Person replied' } }],
];

const store = memoryStore();
const fyllo = createFramework({
  store,
  runtime: fakeRuntime({ scripts: Array.from({ length: 1000 }, () => echoWorker) }),
  sources: [cliSource({ input: process.stdin, output: process.stdout })],
  gate: allowlistGate({ cli: { humans: ['me'] } }),
  playbooks: [echoPlaybook],
  observers: [
    {
      on(event) {
        if (event.type === 'ticket.created')
          console.log(`  · ticket ${event.ticket.id} created (${event.ticket.playbook})`);
        if (event.type === 'ticket.stage') console.log(`  · stage ${event.from} → ${event.to}`);
        if (event.type === 'ticket.ended') console.log(`  · ticket ended: ${event.ticket.outcome}`);
        if (event.type === 'trigger.disposed' && event.disposition.decision?.kind === 'ignore') {
          console.log(`  · ignored: ${event.disposition.decision.reason}`);
        }
        if (event.type === 'trigger.disposed' && event.disposition.routing) {
          console.log('  · no playbook started it; it waits for the router (not available in M0)');
        }
      },
    },
  ],
});

console.log(
  'Fyllo M0 demo. Type "!echo hello", then reply to finish. "#topic text" uses another thread. Ctrl-D quits.',
);
await fyllo.start();
process.stdin.on('end', async () => {
  await fyllo.stop();
  const { tickets, decisions } = store.snapshot();
  console.log(`\n${tickets.length} tickets, ${decisions.length} decisions.`);
});
